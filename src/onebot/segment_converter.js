// @ts-check
"use strict";

/**
 * NTQQ <-> OneBot v11 Segment & Rich Media Converter (`src/onebot/segment_converter.js`)
 *
 * Handles bidirectional conversion between NTQQ kernel `msgElements` and OneBot v11
 * message segments, market-face/pic/record URL derivation, transient base64 stripping,
 * and video thumbnail synthesis.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { execFile } = require("child_process");
const { pathToFileURL } = require("url");

const { segmentsToCqCode, normalizeOneBotMessage } = require("./cq_codec");
const { pickPositiveUin, lookupCachedUin, hasUnconfirmedSendStatus } = require("./stores");
const { resolveMediaSource } = require("../core/media_security");
const { resolveFfmpegPathFromEnv } = require("../core/env");
const {
  prepareVoiceMedia,
  DEFAULT_WAVE_AMPLITUDES,
} = require("../core/audio_codec");

/**
 * @typedef {import("../types").OneBotSegment} OneBotSegment
 */

// Minimal valid 1x1 black RGB PNG (67 bytes) for fallback video thumbnail when ffmpeg is absent
const FALLBACK_VIDEO_THUMB_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYGAAAAAEAAH2FzhVAAAAAElFTkSuQmCC",
  "base64"
);
const FALLBACK_VIDEO_THUMB_MD5 = crypto
  .createHash("md5")
  .update(FALLBACK_VIDEO_THUMB_PNG)
  .digest("hex");

/**
 * Resolves the canonical URL (or local `file://` URI) for an NTQQ mall sticker
 * (`marketFaceElement`) or raw hex `emojiId` string.
 *
 * @param {string | Record<string, any> | null | undefined} marketFaceElement
 * @returns {string}
 */
function buildNtMarketFaceUrl(marketFaceElement) {
  if (typeof marketFaceElement === "string") {
    const emojiId = marketFaceElement.trim().toLowerCase();
    if (/^[0-9a-f]{4,64}$/.test(emojiId)) {
      return `https://gxh.vip.qq.com/club/item/parcel/item/${emojiId.slice(0, 2)}/${emojiId}/raw300.gif`;
    }
    return "";
  }
  if (!marketFaceElement || typeof marketFaceElement !== "object") return "";
  if (typeof marketFaceElement.__base64Uri === "string" && marketFaceElement.__base64Uri) {
    return marketFaceElement.__base64Uri;
  }
  const directUrl = String(marketFaceElement.url || "").trim();
  if (directUrl) {
    return directUrl;
  }
  const emojiId = String(marketFaceElement.emojiId || "").trim().toLowerCase();
  if (/^[0-9a-f]{4,64}$/.test(emojiId)) {
    return `https://gxh.vip.qq.com/club/item/parcel/item/${emojiId.slice(0, 2)}/${emojiId}/raw300.gif`;
  }
  const candidatePaths = [
    marketFaceElement.dynamicFacePath,
    marketFaceElement.staticFacePath,
  ];
  for (const rawPath of candidatePaths) {
    if (typeof rawPath !== "string") continue;
    const localPath = rawPath.trim();
    if (!localPath) continue;
    try {
      return pathToFileURL(localPath).href;
    } catch (_urlErr) {
      // Non-absolute or platform-mismatched local path; fall back to plain file:// URI
      return `file://${localPath}`;
    }
  }
  return "";
}

/**
 * Removes transient hydrated `__base64Uri` / `__localFileUrl` properties from a
 * single NTQQ element sub-record (`picElement`, `pttElement`, or `videoElement`).
 *
 * @param {any} target
 */
function _deleteTransientMediaProps(target) {
  if (!target || typeof target !== "object") return;
  for (const key of ["__base64Uri", "__localFileUrl"]) {
    if (key in target) {
      try {
        delete target[key];
      } catch (_deleteErr) {
        // Non-configurable or proxy-backed element; clear property value directly
        target[key] = undefined;
      }
    }
  }
}

/**
 * Removes transient hydrated `__base64Uri` and `__localFileUrl` properties
 * attached to NTQQ raw message elements (`picElement`, `pttElement`, `videoElement`)
 * so stored raw messages do not retain megabytes of base64 data or stale file URLs.
 *
 * @template T
 * @param {T} ntMsg
 * @returns {T}
 */
function stripTransientNtMedia(ntMsg) {
  const msgObj = /** @type {any} */ (ntMsg);
  if (msgObj && Array.isArray(msgObj.elements)) {
    for (const el of msgObj.elements) {
      if (!el || typeof el !== "object") continue;
      _deleteTransientMediaProps(el.picElement);
      _deleteTransientMediaProps(el.pttElement);
      _deleteTransientMediaProps(el.videoElement);
    }
  }
  return ntMsg;
}

/**
 * @param {string} stderrText
 * @returns {number}
 */
function parseFfmpegDurationSeconds(stderrText) {
  const m = /Duration:\s*(\d{2}):(\d{2}):(\d{2}(?:\.\d+)?)/i.exec(String(stderrText || ""));
  if (!m) return 0;
  const sec = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
  return Number.isFinite(sec) && sec > 0 ? Math.max(1, Math.round(sec)) : 0;
}

/**
 * @param {Record<string, any>} videoMedia
 * @param {Record<string, any>} data
 * @param {Record<string, any>} [ctx={}]
 */
async function buildVideoThumbnail(videoMedia, data, ctx = {}) {
  const explicitCover = String(data.cover || data.thumb || "").trim();
  if (explicitCover) {
    try {
      const coverMedia =
        typeof ctx.resolveMediaSource === "function"
          ? await ctx.resolveMediaSource(explicitCover, { kind: "image", preferredExt: ".jpg" })
          : await resolveMediaSource(explicitCover, {
              tempDir: ctx.tempDir,
              preferredExt: ".jpg",
              maxMediaBytes: ctx.maxMediaBytes,
              allowPrivateUrls: ctx.allowPrivateUrls,
              allowPrivateMediaUrls: ctx.allowPrivateMediaUrls,
              allowArbitraryLocalFiles: ctx.allowArbitraryLocalFiles,
              allowedFileDirs: ctx.allowedFileDirs,
            });
      if (coverMedia && coverMedia.localPath) {
        return {
          thumbMedia: coverMedia,
          localPath: coverMedia.localPath,
          md5HexStr: coverMedia.md5HexStr,
          fileSize: Number(coverMedia.fileSize || 0),
          width: Number(coverMedia.width || 480),
          height: Number(coverMedia.height || 270),
          probedDuration: 0,
        };
      }
    } catch (coverErr) {
      // Explicit cover image failed to resolve; fall back to ffmpeg frame extraction or 1x1 PNG
      ctx.logger?.debug?.("segment_converter:videoCoverFallback", coverErr);
    }
  }

  const baseTempDir = String(ctx.tempDir || path.join(os.tmpdir(), "rosmontis-media"));
  await fs.promises.mkdir(baseTempDir, { recursive: true });
  const randSuffix = `${Date.now()}_${crypto.randomBytes(4).toString("hex")}`;

  const ffmpegBin = resolveFfmpegPathFromEnv(ctx.ffmpegPath);
  if (ffmpegBin && videoMedia?.localPath) {
    const jpgThumbPath = path.join(baseTempDir, `vthumb_${randSuffix}.jpg`);
    const timeoutMs = Math.max(1500, Number(ctx.transcodeTimeoutMs || 10000));
    /** @type {{ err: any, stderr: string }} */
    const ffResult = await new Promise((resolve) => {
      execFile(
        ffmpegBin,
        [
          "-hide_banner",
          "-y",
          "-i",
          videoMedia.localPath,
          "-frames:v",
          "1",
          "-vf",
          "scale='min(480,iw)':-2",
          "-q:v",
          "5",
          jpgThumbPath,
        ],
        { timeout: timeoutMs, windowsHide: true, maxBuffer: 2 * 1024 * 1024 },
        (err, _stdout, stderr) => {
          resolve({ err, stderr: String(stderr || "") });
        }
      );
    });
    const probedDuration = parseFfmpegDurationSeconds(ffResult.stderr);
    try {
      const buf = await fs.promises.readFile(jpgThumbPath);
      if (buf.length > 0) {
        const md5HexStr = crypto.createHash("md5").update(buf).digest("hex");
        const cleanup = async () => {
          try {
            await fs.promises.unlink(jpgThumbPath);
          } catch (_unlinkErr) {
            // Best-effort cleanup of temp ffmpeg thumbnail
          }
        };
        return {
          thumbMedia: { localPath: jpgThumbPath, isTemp: true, cleanup },
          localPath: jpgThumbPath,
          md5HexStr,
          fileSize: buf.length,
          width: 480,
          height: 270,
          probedDuration,
        };
      }
    } catch (readErr) {
      // ffmpeg absent or failed to emit a thumbnail frame; fall back to synthetic 1x1 PNG
      ctx.logger?.debug?.("segment_converter:ffmpegThumbReadFallback", readErr);
    }
    try {
      await fs.promises.unlink(jpgThumbPath);
    } catch (_unlinkErr) {
      // Temp thumbnail file was never written or already removed
    }
  }

  const pngThumbPath = path.join(baseTempDir, `vthumb_${randSuffix}.png`);
  await fs.promises.writeFile(pngThumbPath, FALLBACK_VIDEO_THUMB_PNG);
  const cleanup = async () => {
    try {
      await fs.promises.unlink(pngThumbPath);
    } catch (_unlinkErr) {
      // Best-effort cleanup of fallback PNG thumbnail
    }
  };
  return {
    thumbMedia: { localPath: pngThumbPath, isTemp: true, cleanup },
    localPath: pngThumbPath,
    md5HexStr: FALLBACK_VIDEO_THUMB_MD5,
    fileSize: FALLBACK_VIDEO_THUMB_PNG.length,
    width: 480,
    height: 270,
    probedDuration: 0,
  };
}

/**
 * @param {string} localPath
 * @returns {string}
 */
function safePathToFileUrl(localPath) {
  const trimmed = String(localPath || "").trim();
  if (!trimmed) return "";
  try {
    if (path.isAbsolute(trimmed)) {
      return pathToFileURL(trimmed).href;
    }
  } catch (_urlErr) {
    // Non-standard absolute path; fall back to manual slash-normalized file:// URI
  }
  return `file://${trimmed.replace(/\\/g, "/")}`;
}

/**
 * Builds the best available download/display URL for an NTQQ `picElement`.
 *
 * @param {Record<string, any> | null | undefined} picElement
 * @param {number} [chatType]
 * @returns {string}
 */
function buildNtPicUrl(picElement, chatType) {
  void chatType;
  if (!picElement || typeof picElement !== "object") return "";
  if (typeof picElement.__base64Uri === "string" && picElement.__base64Uri) {
    return picElement.__base64Uri;
  }
  const origin = String(picElement.originImageUrl || "").trim();
  if (origin) {
    if (/^https?:\/\//i.test(origin)) {
      if (!origin.includes("multimedia.nt.qq.com.cn/download") || origin.includes("rkey=")) {
        return origin;
      }
    } else if (origin.startsWith("/download")) {
      if (origin.includes("rkey=")) {
        return `https://multimedia.nt.qq.com.cn${origin}`;
      }
    } else if (origin.startsWith("/")) {
      return `https://gchat.qpic.cn${origin}`;
    }
  }
  if (typeof picElement.__localFileUrl === "string" && picElement.__localFileUrl) {
    return picElement.__localFileUrl;
  }
  const md5 = String(picElement.md5HexStr || "").toUpperCase();
  if (!origin.startsWith("/download") && md5 && /^[0-9A-F]{32}$/.test(md5)) {
    return `https://gchat.qpic.cn/gchatpic_new/0/0-0-${md5}/0?term=2`;
  }
  /** @type {string[]} */
  const candidatePaths = [];
  if (picElement.sourcePath) candidatePaths.push(String(picElement.sourcePath));
  if (picElement.thumbPath instanceof Map) {
    for (const p of picElement.thumbPath.values()) {
      if (p) candidatePaths.push(String(p));
    }
  } else if (picElement.thumbPath && typeof picElement.thumbPath === "object") {
    for (const p of Object.values(picElement.thumbPath)) {
      if (p) candidatePaths.push(String(p));
    }
  }
  if (!origin.startsWith("/download")) {
    for (const localPath of candidatePaths) {
      const fileUrl = safePathToFileUrl(localPath);
      if (fileUrl) return fileUrl;
    }
  }
  if (origin.startsWith("/download")) {
    return `https://multimedia.nt.qq.com.cn${origin}`;
  }
  return "";
}

/**
 * Builds an internal `ntqq://record?...` token URI for an NTQQ `pttElement`.
 *
 * @param {Record<string, any> | null | undefined} pttElement
 * @returns {string}
 */
function buildNtRecordUri(pttElement) {
  if (!pttElement || typeof pttElement !== "object") return "";
  const params = new URLSearchParams();
  if (pttElement.fileUuid) params.set("uuid", String(pttElement.fileUuid));
  if (pttElement.md5HexStr) params.set("md5", String(pttElement.md5HexStr));
  if (pttElement.fileName) params.set("file", String(pttElement.fileName));
  const qs = params.toString();
  return qs ? `ntqq://record?${qs}` : "";
}

/**
 * Verifies that a cached `MessageIdStore` entry found via `(chatType, peerUid, msgSeq)`
 * fallback is consistent with the incoming NTQQ `replyElement`'s sender/time metadata.
 *
 * @param {Record<string, any>} re
 * @param {Record<string, any>} hit
 * @returns {boolean}
 */
function _replyElementMatchesEntry(re, hit) {
  if (!re || !hit) return false;
  if (hit.seqProvisional || hasUnconfirmedSendStatus(hit.rawMsg)) return false;

  const reUin = pickPositiveUin(re.senderUid, re.senderUin);
  const hitUin = pickPositiveUin(hit.senderUin);
  if (reUin > 0 && hitUin > 0 && reUin !== hitUin) {
    return false;
  }

  const reUid =
    typeof re.senderUidStr === "string" && re.senderUidStr.trim() && re.senderUidStr.trim() !== "0"
      ? re.senderUidStr.trim()
      : typeof re.senderUid === "string" && re.senderUid.trim().startsWith("u_")
      ? re.senderUid.trim()
      : "";
  const hitUid =
    typeof hit.senderUid === "string" && hit.senderUid.trim() && hit.senderUid.trim() !== "0"
      ? hit.senderUid.trim()
      : "";
  if (reUid && hitUid && reUid !== hitUid) {
    return false;
  }

  const reTime = Number(re.replyMsgTime || 0);
  const hitTime = Number(hit.msgTime ?? hit.time ?? 0);
  if (Number.isFinite(reTime) && reTime > 0 && Number.isFinite(hitTime) && hitTime > 0) {
    if (Math.abs(reTime - hitTime) > 300) {
      return false;
    }
  }
  return true;
}

/**
 * Convert NTQQ `ntMsg` (or `{ elements, chatType, peerUid }`) into OneBot v11
 * `{ segments, raw_message }`.
 *
 * @param {Record<string, any> | Array<Record<string, any>> | null | undefined} ntMsg
 * @param {Record<string, any>} [ctx={}]
 * @returns {{ segments: OneBotSegment[], raw_message: string }}
 */
function ntMsgToOneBotSegments(ntMsg, ctx = {}) {
  const msgObj = !Array.isArray(ntMsg) && ntMsg && typeof ntMsg === "object" ? ntMsg : null;
  const elements = Array.isArray(ntMsg)
    ? ntMsg
    : Array.isArray(msgObj?.elements)
    ? msgObj.elements
    : [];
  const chatType = Number(msgObj?.chatType || ctx.chatType || 1);
  const peerUid = String(msgObj?.peerUid || ctx.peerUid || "");
  const uinUidStore = ctx.uinUidStore || null;
  const messageIdStore = ctx.messageIdStore || ctx.msgIdStore || null;

  if (uinUidStore && msgObj) {
    uinUidStore.rememberFromNtMsg(msgObj);
  }

  /** @type {OneBotSegment[]} */
  const segments = [];
  for (const el of elements) {
    if (!el || typeof el !== "object") continue;
    const elType = Number(el.elementType || 0);

    // 1: textElement (text & @ mentions)
    if (elType === 1 && el.textElement) {
      const te = el.textElement;
      const atType = Number(te.atType || 0);
      if (atType === 1) {
        segments.push({
          type: "at",
          data: {
            qq: "all",
            ...(te.content ? { name: String(te.content).replace(/^@/, "") } : {}),
          },
        });
      } else if (atType === 2) {
        let qq = "";
        const posAtUin = pickPositiveUin(te.atUid);
        if (posAtUin > 0) {
          qq = String(posAtUin);
        } else if (uinUidStore && te.atNtUid) {
          const resolved = pickPositiveUin(lookupCachedUin(uinUidStore, te.atNtUid));
          if (resolved > 0) qq = String(resolved);
        }
        if (!qq && te.atNtUid) {
          qq = String(te.atNtUid);
        }
        const name = te.content ? String(te.content).replace(/^@/, "").trim() : "";
        segments.push({
          type: "at",
          data: {
            qq: String(qq || "0"),
            ...(name ? { name } : {}),
          },
        });
      } else {
        const text = String(te.content ?? "");
        if (text !== "") {
          segments.push({
            type: "text",
            data: { text },
          });
        }
      }
      continue;
    }

    // 2: picElement
    if (elType === 2 && el.picElement) {
      const pe = el.picElement;
      const url = buildNtPicUrl(pe, chatType);
      const file =
        pe.fileName ||
        (pe.md5HexStr ? `${String(pe.md5HexStr).toLowerCase()}.jpg` : "") ||
        pe.fileUuid ||
        "image.jpg";
      segments.push({
        type: "image",
        data: {
          file: String(file),
          ...(url ? { url } : {}),
          ...(pe.fileUuid ? { file_id: String(pe.fileUuid) } : {}),
          file_size: String(pe.fileSize ?? 0),
          sub_type: Number(pe.picSubType ?? 0),
          ...(pe.summary ? { summary: String(pe.summary) } : {}),
        },
      });
      continue;
    }

    // 3: fileElement
    if (elType === 3 && el.fileElement) {
      const fe = el.fileElement;
      const fileName = String(fe.fileName || "file");
      const fileId = String(fe.fileUuid || fe.fileBizId || fe.fileMd5 || fileName);
      const fileSize = Number(fe.fileSize || 0);
      segments.push({
        type: "file",
        data: {
          file: fileName,
          name: fileName,
          file_name: fileName,
          file_id: fileId,
          size: fileSize,
          file_size: fileSize,
          ...(fe.fileMd5 ? { file_hash: String(fe.fileMd5) } : {}),
          ...(fe.filePath ? { path: String(fe.filePath) } : {}),
          busid: Number(fe.fileBizId || 102),
        },
      });
      continue;
    }

    // 4: pttElement (voice record)
    if (elType === 4 && el.pttElement) {
      const ptt = el.pttElement;
      const pttLocal = String(ptt.filePath || ptt.sourcePath || "");
      let url = "";
      if (typeof ptt.__base64Uri === "string" && ptt.__base64Uri) {
        url = ptt.__base64Uri;
      } else if (typeof ptt.__localFileUrl === "string" && ptt.__localFileUrl) {
        url = ptt.__localFileUrl;
      } else if (pttLocal && fs.existsSync(pttLocal)) {
        url = pathToFileURL(pttLocal).href;
      } else {
        url = buildNtRecordUri(ptt);
      }
      const file = String(
        ptt.fileName || ptt.md5HexStr || ptt.fileUuid || url || "record.amr"
      );
      segments.push({
        type: "record",
        data: {
          file,
          ...(pttLocal ? { path: pttLocal } : {}),
          ...(url ? { url } : {}),
          ...(ptt.fileUuid ? { file_id: String(ptt.fileUuid) } : {}),
          file_size: String(ptt.fileSize || 0),
          magic: ptt.voiceChangeType ? "1" : "0",
        },
      });
      continue;
    }

    // 5: videoElement
    if (elType === 5 && el.videoElement) {
      const ve = el.videoElement;
      const veLocal = String(ve.filePath || ve.sourcePath || "");
      let url = "";
      if (typeof ve.__base64Uri === "string" && ve.__base64Uri) {
        url = ve.__base64Uri;
      } else if (typeof ve.__localFileUrl === "string" && ve.__localFileUrl) {
        url = ve.__localFileUrl;
      } else if (veLocal && fs.existsSync(veLocal)) {
        url = pathToFileURL(veLocal).href;
      }
      const file = String(
        ve.fileName || ve.videoMd5 || ve.md5HexStr || ve.fileUuid || "video.mp4"
      );
      segments.push({
        type: "video",
        data: {
          file,
          ...(veLocal ? { path: veLocal } : {}),
          ...(url ? { url } : {}),
          ...(ve.fileUuid ? { file_id: String(ve.fileUuid) } : {}),
          file_size: String(ve.fileSize || 0),
        },
      });
      continue;
    }

    // 6: faceElement (standard emoji, dice, rps, poke)
    if (elType === 6 && el.faceElement) {
      const face = el.faceElement;
      const idx = Number(face.faceIndex ?? 0);
      if (face.pokeType !== undefined && face.pokeType !== null && Number(face.faceType) === 5) {
        segments.push({
          type: "poke",
          data: {
            type: String(face.pokeType),
            id: String(face.vasPokeId ?? 0),
            ...(face.vasPokeName ? { name: String(face.vasPokeName) } : {}),
          },
        });
      } else if (idx === 358 || (Number(face.faceType) === 4 && String(face.faceText || "").includes("骰子"))) {
        segments.push({
          type: "dice",
          data: { result: String(face.resultId || "1") },
        });
      } else if (idx === 359 || (Number(face.faceType) === 4 && String(face.faceText || "").includes("猜拳"))) {
        segments.push({
          type: "rps",
          data: { result: String(face.resultId || "1") },
        });
      } else {
        const hasResultId =
          face.resultId !== undefined &&
          face.resultId !== null &&
          String(face.resultId) !== "";
        segments.push({
          type: "face",
          data: {
            id: String(idx),
            ...(hasResultId ? { resultId: String(face.resultId) } : {}),
          },
        });
      }
      continue;
    }

    // 7: replyElement
    if (elType === 7 && el.replyElement) {
      const re = el.replyElement;
      const rawReplyMsgId =
        re.replayMsgId && String(re.replayMsgId) !== "0"
          ? String(re.replayMsgId)
          : re.sourceMsgIdInRecords && String(re.sourceMsgIdInRecords) !== "0"
          ? String(re.sourceMsgIdInRecords)
          : "";
      const rawReplySeq =
        re.replayMsgSeq && String(re.replayMsgSeq) !== "0" ? String(re.replayMsgSeq) : "";

      let resolvedShortId = null;
      let seqLookupMismatch = false;
      if (messageIdStore) {
        if (rawReplyMsgId) {
          const hit = messageIdStore.getByMsgId(rawReplyMsgId);
          if (hit) resolvedShortId = hit.shortId;
        }
        if (!resolvedShortId && rawReplySeq && peerUid) {
          const hit = messageIdStore.getByPeerAndSeq(chatType, peerUid, rawReplySeq);
          if (hit) {
            if (_replyElementMatchesEntry(re, hit)) {
              resolvedShortId = hit.shortId;
            } else {
              seqLookupMismatch = true;
            }
          }
        }
        if (!resolvedShortId && (rawReplyMsgId || rawReplySeq)) {
          const reSenderUin = pickPositiveUin(re.senderUid, re.senderUin);
          const reSenderUid = re.senderUidStr ? String(re.senderUidStr) : "";
          const syntheticKey = seqLookupMismatch
            ? `seq_${chatType}_${peerUid}_${rawReplySeq}_${
                reSenderUin > 0 ? reSenderUin : reSenderUid || re.replyMsgTime || "mismatch"
              }`
            : `seq_${chatType}_${peerUid}_${rawReplySeq}`;
          resolvedShortId = messageIdStore.register(
            rawReplyMsgId || syntheticKey,
            { chatType, peerUid, guildId: "" },
            rawReplySeq || "0",
            {
              senderUin: reSenderUin > 0 ? String(reSenderUin) : re.senderUid ? String(re.senderUid) : "",
              senderUid: reSenderUid,
              msgTime: Number(re.replyMsgTime || 0),
              ...(seqLookupMismatch ? { provisionalSeq: true } : {}),
            }
          );
        }
      }
      const replyId = resolvedShortId || rawReplyMsgId || rawReplySeq || "0";
      segments.push({
        type: "reply",
        data: { id: String(replyId) },
      });
      continue;
    }

    // 8: grayTipElement (only include if it carries text inside a normal message; system notices are handled separately)
    if (elType === 8 && el.grayTipElement) {
      continue;
    }

    // 9: walletElement (QQ red packet — read-only metadata, never opened/claimed)
    if (elType === 9 || el.walletElement) {
      const we = el.walletElement && typeof el.walletElement === "object" ? el.walletElement : {};
      const aio =
        (we.receiver && typeof we.receiver === "object" ? we.receiver : null) ||
        (we.sender && typeof we.sender === "object" ? we.sender : null) ||
        {};
      const rawTitle = String(aio.title || we.title || we.pcBody || "").trim();
      const rawNotice = String(aio.notice || we.notice || "").trim();
      const rawSubTitle = String(aio.subTitle || "").trim();
      const rawContent = String(aio.content || "").trim();
      const cleanedNotice = rawNotice.replace(/^\[QQ红包\]\s*/i, "").trim();
      const genericFallback = /^请使用新版.*查收红包/;
      const title =
        rawTitle ||
        (cleanedNotice && !genericFallback.test(cleanedNotice) ? cleanedNotice : "") ||
        "QQ红包";
      const msgTypeNum = Number(we.msgType ?? 0);
      const redTypeNum = Number(we.redType ?? 0);
      const rawTargets = Array.isArray(we.grapUin)
        ? we.grapUin
        : Array.isArray(we.grabUin)
        ? we.grabUin
        : [];
      const targetUins = rawTargets
        .map((/** @type {any} */ u) => pickPositiveUin(u))
        .filter((/** @type {number} */ u) => u > 0)
        .map((/** @type {number} */ u) => String(u));
      segments.push({
        type: "redbag",
        data: {
          title,
          ...(rawSubTitle ? { sub_title: rawSubTitle } : {}),
          ...(rawContent ? { content: rawContent } : {}),
          ...(rawNotice ? { notice: rawNotice } : {}),
          ...(msgTypeNum > 0 ? { msg_type: String(msgTypeNum) } : {}),
          ...(redTypeNum > 0 ? { red_type: String(redTypeNum) } : {}),
          ...(we.billNo ? { bill_no: String(we.billNo) } : {}),
          ...(targetUins.length > 0 ? { target_uins: targetUins.join("|") } : {}),
        },
      });
      continue;
    }

    // 10: arkElement (JSON card)
    if (elType === 10 && el.arkElement) {
      const bytesData = el.arkElement.bytesData || "";
      if (bytesData) {
        segments.push({
          type: "json",
          data: { data: String(bytesData) },
        });
      }
      continue;
    }

    // 11: marketFaceElement (mall sticker)
    if (elType === 11 && el.marketFaceElement) {
      const mf = el.marketFaceElement;
      const mfUrl = buildNtMarketFaceUrl(mf);
      segments.push({
        type: "mface",
        data: {
          emoji_id: String(mf.emojiId || ""),
          emoji_package_id: String(mf.emojiPackageId || ""),
          key: String(mf.key || ""),
          summary: String(mf.faceName || "[商城表情]"),
          ...(mfUrl ? { url: mfUrl } : {}),
        },
      });
      continue;
    }

    // 16: multiForwardMsgElement (merged forward message)
    if (elType === 16 && el.multiForwardMsgElement) {
      const fwd = el.multiForwardMsgElement;
      let xmlResId = "";
      if (!fwd.resId && fwd.xmlContent) {
        const m = /\b(?:m_resid|resid)="([^"]+)"/i.exec(String(fwd.xmlContent));
        if (m && m[1]) xmlResId = m[1];
      }
      const resId = String(fwd.resId || xmlResId || msgObj?.msgId || "");
      segments.push({
        type: "forward",
        data: {
          id: resId,
          ...(fwd.xmlContent ? { content: String(fwd.xmlContent) } : {}),
        },
      });
      continue;
    }
  }

  if (segments.length === 0 && msgObj && Number(msgObj.msgType) === 10) {
    segments.push({
      type: "redbag",
      data: { title: "QQ红包" },
    });
  }

  return {
    segments,
    raw_message: segmentsToCqCode(segments),
  };
}

/**
 * Selects the primary media source string from a OneBot segment `data` object.
 *
 * @param {Record<string, any>} data
 * @returns {string}
 */
function pickMediaSource(data) {
  const file = String(data.file ?? "").trim();
  const url = String(data.url ?? "").trim();
  const fallback =
    file || url || String(data.path ?? "").trim() || String(data.media ?? "").trim();
  if (!file) return fallback;
  if (/^(base64:\/\/|data:|https?:\/\/|file:\/\/)/i.test(file) || /[\\/]/.test(file)) {
    return file;
  }
  if (/^(https?:\/\/|base64:\/\/|data:|file:\/\/)/i.test(url)) {
    return url;
  }
  return fallback;
}

/**
 * Convert OneBot v11 message (array of segments or CQ-code string) into NTQQ
 * `msgElements` array ready for `nodeIKernelMsgService/sendMsg`.
 *
 * @param {string | OneBotSegment | OneBotSegment[]} message
 * @param {Record<string, any>} [ctx={}]
 * @returns {Promise<{
 *   elements: Array<Record<string, any>>,
 *   sideEffects: Array<Record<string, any>>,
 *   pokeTargets: Array<Record<string, any>>,
 *   cleanupCallbacks: Array<() => void>,
 *   tempFiles: string[],
 * }>}
 */
async function oneBotSegmentsToNtElements(message, ctx = {}) {
  const segments = normalizeOneBotMessage(message, Boolean(ctx.autoEscape));
  const uinUidStore = ctx.uinUidStore || null;
  const messageIdStore = ctx.messageIdStore || ctx.msgIdStore || null;
  const invokeNt = ctx.invokeNt || null;
  /** @type {Array<Record<string, any>>} */
  const elements = [];
  /** @type {Array<Record<string, any>>} */
  const sideEffects = [];
  /** @type {Array<() => void>} */
  const cleanupCallbacks = [];
  /** @type {string[]} */
  const tempFiles = [];

  /** @param {Record<string, any> | null | undefined} media */
  function trackTempMedia(media) {
    if (media && media.isTempFile && media.localPath) {
      const tempPath = media.localPath;
      tempFiles.push(tempPath);
      cleanupCallbacks.push(() => {
        try {
          if (fs.existsSync(tempPath)) {
            fs.unlinkSync(tempPath);
          }
        } catch (unlinkErr) {
          // Temp file may already have been pruned or transiently locked by NTQQ
          ctx.logger?.debug?.("segment_converter:cleanupTempMedia", unlinkErr);
        }
      });
    }
  }

  for (const seg of segments) {
    const type = String(seg.type || "").toLowerCase();
    const data = seg.data && typeof seg.data === "object" ? seg.data : {};

    if (type === "text") {
      const content = String(data.text ?? "");
      if (content !== "") {
        elements.push({
          elementType: 1,
          elementId: "",
          textElement: {
            content,
            atType: 0,
            atUid: "",
            atTinyId: "",
            atNtUid: "",
          },
        });
      }
      continue;
    }

    if (type === "at") {
      const qq = String(data.qq ?? data.id ?? "").trim();
      if (qq === "all" || qq === "0") {
        const display = data.name
          ? String(data.name).startsWith("@")
            ? String(data.name)
            : `@${data.name}`
          : "@全体成员";
        elements.push({
          elementType: 1,
          elementId: "",
          textElement: {
            content: display,
            atType: 1,
            atUid: "0",
            atTinyId: "",
            atNtUid: "all",
          },
        });
      } else if (qq) {
        let uid = "";
        if (typeof ctx.resolveUid === "function") {
          uid = await ctx.resolveUid(qq);
        } else if (uinUidStore) {
          uid = await uinUidStore.resolveUid(qq, invokeNt);
        }
        let displayName = data.name ? String(data.name).replace(/^@/, "") : "";
        if (!displayName && uinUidStore) {
          const gKey = ctx.groupId ? `${ctx.groupId}:${qq}` : "";
          const gMeta = gKey ? uinUidStore.groupMemberMeta.get(gKey) : null;
          const uMeta = uinUidStore.userMeta.get(qq);
          displayName = gMeta?.card || gMeta?.nickname || uMeta?.nickname || qq;
        }
        if (!displayName) displayName = qq;
        elements.push({
          elementType: 1,
          elementId: "",
          textElement: {
            content: `@${displayName}`,
            atType: 2,
            atUid: qq,
            atTinyId: "",
            atNtUid: String(uid || ""),
          },
        });
      }
      continue;
    }

    if (type === "reply") {
      const rawId = data.id ?? data.message_id;
      /** @type {Record<string, any> | null} */
      let entry = null;
      if (messageIdStore && rawId !== undefined && rawId !== null) {
        entry = messageIdStore.getByShortId(rawId) || messageIdStore.getByMsgId(rawId);
      }
      const replayMsgId = entry?.msgId && /^\d+$/.test(String(entry.msgId)) ? String(entry.msgId) : "0";
      const replayMsgSeq = String(entry?.msgSeq || data.seq || "0");
      const senderUin = String(entry?.senderUin || data.qq || "0");
      const senderUid = String(entry?.senderUid || (uinUidStore ? uinUidStore.getUidSync(senderUin) : "") || "");
      elements.push({
        elementType: 7,
        elementId: "",
        replyElement: {
          replayMsgId,
          replayMsgSeq,
          replayMsgRootSeq: "0",
          replayMsgRootMsgId: "0",
          replayMsgRootCommentCnt: "0",
          sourceMsgIdInRecords: replayMsgId,
          sourceMsgText: "",
          senderUid: senderUin,
          senderUidStr: senderUid,
          replyMsgClientSeq: "0",
          replyMsgTime: String(entry?.msgTime || Math.floor(Date.now() / 1000)),
          replyMsgRevokeType: 0,
          sourceMsgTextElems: [],
          sourceMsgIsIncPic: false,
          sourceMsgExpired: false,
        },
      });
      continue;
    }

    if (type === "face") {
      const faceIndex = Number(data.id ?? 0);
      const rawResultId = data.resultId ?? data.result_id;
      const hasResultId =
        rawResultId !== undefined && rawResultId !== null && String(rawResultId) !== "";
      const isLarge =
        data.large === true ||
        data.large === "true" ||
        data.large === 1 ||
        data.large === "1";
      elements.push({
        elementType: 6,
        elementId: "",
        faceElement: {
          faceIndex,
          faceType: isLarge || hasResultId ? 3 : faceIndex >= 1000 ? 2 : 1,
          faceText: data.text ? String(data.text) : "",
          imageType: 0,
          packId: hasResultId ? "1" : "0",
          stickerId: "0",
          sourceType: hasResultId ? 1 : 0,
          stickerType: hasResultId ? 2 : isLarge ? 1 : 0,
          resultId: hasResultId ? String(rawResultId) : "",
          surpriseId: "",
          randomType: 1,
        },
      });
      continue;
    }

    if (type === "dice" || type === "rps") {
      const isDice = type === "dice";
      elements.push({
        elementType: 6,
        elementId: "",
        faceElement: {
          faceIndex: isDice ? 358 : 359,
          faceType: 4,
          faceText: isDice ? "[骰子]" : "[包剪锤]",
          imageType: 0,
          packId: "1",
          stickerId: isDice ? "33" : "34",
          sourceType: 1,
          stickerType: 2,
          resultId: data.result ? String(data.result) : "",
          surpriseId: "",
          randomType: 1,
        },
      });
      continue;
    }

    if (type === "mface" || type === "marketface") {
      elements.push({
        elementType: 11,
        elementId: "",
        marketFaceElement: {
          itemType: 6,
          faceInfo: 1,
          emojiPackageId: Number(data.emoji_package_id || data.tab_id || 0),
          subType: 3,
          faceName: String(data.summary || "[商城表情]"),
          emojiId: String(data.emoji_id || ""),
          key: String(data.key || ""),
          staticFacePath: "",
          dynamicFacePath: "",
        },
      });
      continue;
    }

    if (type === "image") {
      const imgEmojiId = String(data.emoji_id ?? "").trim();
      if (imgEmojiId) {
        elements.push({
          elementType: 11,
          elementId: "",
          marketFaceElement: {
            itemType: 6,
            faceInfo: 1,
            emojiPackageId: Number(data.emoji_package_id || data.tab_id || 0),
            subType: 3,
            faceName: String(data.summary || data.name || "[商城表情]"),
            emojiId: imgEmojiId,
            key: String(data.key || ""),
            staticFacePath: "",
            dynamicFacePath: "",
          },
        });
        continue;
      }
      const src = pickMediaSource(data);
      const media =
        typeof ctx.resolveMediaSource === "function"
          ? await ctx.resolveMediaSource(src, { kind: "image" })
          : await resolveMediaSource(src, {
              tempDir: ctx.tempDir,
              maxMediaBytes: ctx.maxMediaBytes,
              allowPrivateUrls: ctx.allowPrivateUrls,
              allowPrivateMediaUrls: ctx.allowPrivateMediaUrls,
              allowArbitraryLocalFiles: ctx.allowArbitraryLocalFiles,
              allowedFileDirs: ctx.allowedFileDirs,
            });
      trackTempMedia(media);
      const subType = Number(data.sub_type ?? data.subType ?? 0);
      let finalPath = media.localPath;
      let md5HexStr = media.md5HexStr;
      let fileSize = media.fileSize;
      let fileName = media.fileName;
      if (typeof ctx.prepareNtImagePath === "function") {
        const prepared = await ctx.prepareNtImagePath(media, subType);
        if (prepared && typeof prepared === "object") {
          if (prepared.localPath) finalPath = String(prepared.localPath);
          if (prepared.md5HexStr) md5HexStr = String(prepared.md5HexStr);
          if (prepared.fileSize) fileSize = Number(prepared.fileSize);
          if (prepared.fileName) fileName = String(prepared.fileName);
        } else if (typeof prepared === "string" && prepared) {
          finalPath = prepared;
        }
      }
      const extLower = path.extname(fileName || finalPath || "").toLowerCase();
      const picType = media.isGif || extLower === ".gif"
        ? 2000
        : extLower === ".png"
        ? 1001
        : extLower === ".webp"
        ? 1002
        : extLower === ".bmp"
        ? 1005
        : 1000;
      elements.push({
        elementType: 2,
        elementId: "",
        picElement: {
          md5HexStr,
          fileSize: String(fileSize),
          picWidth: media.width || 512,
          picHeight: media.height || 512,
          fileName,
          sourcePath: finalPath,
          original: true,
          picType,
          picSubType: subType,
          thumbPath: new Map(),
          fileUuid: "",
          fileSubId: "",
          thumbFileSize: 0,
          summary: data.summary ? String(data.summary) : subType === 1 ? "[动画表情]" : "",
        },
      });
      continue;
    }

    if (type === "record") {
      const src = pickMediaSource(data);
      const media =
        typeof ctx.resolveMediaSource === "function"
          ? await ctx.resolveMediaSource(src, { kind: "record", preferredExt: ".amr" })
          : await resolveMediaSource(src, {
              tempDir: ctx.tempDir,
              preferredExt: ".amr",
              maxMediaBytes: ctx.maxMediaBytes,
              allowPrivateUrls: ctx.allowPrivateUrls,
              allowPrivateMediaUrls: ctx.allowPrivateMediaUrls,
              allowArbitraryLocalFiles: ctx.allowArbitraryLocalFiles,
              allowedFileDirs: ctx.allowedFileDirs,
            });
      trackTempMedia(media);

      const voiceMedia = await prepareVoiceMedia(media, {
        tempDir: ctx.tempDir,
        maxMediaBytes: ctx.maxMediaBytes,
        ffmpegPath: ctx.ffmpegPath,
        silkEncoderPath: ctx.silkEncoderPath,
        silkAddonPath: ctx.silkAddonPath,
        nodeBinPath: ctx.nodeBinPath,
        transcodeTimeoutMs: ctx.transcodeTimeoutMs,
      });
      if (voiceMedia.extraTempMedia) {
        trackTempMedia(voiceMedia.extraTempMedia);
      }

      let finalPath = voiceMedia.localPath;
      let md5HexStr = voiceMedia.md5HexStr;
      let fileSize = voiceMedia.fileSize;
      let fileName = voiceMedia.fileName || path.basename(finalPath);
      let formatType = Number(voiceMedia.formatType || 1);
      let waveAmplitudes = Array.isArray(voiceMedia.waveAmplitudes)
        ? voiceMedia.waveAmplitudes
        : [...DEFAULT_WAVE_AMPLITUDES];
      const explicitDuration = Number(data.duration);
      const hasExplicitDuration = Number.isFinite(explicitDuration) && explicitDuration > 0;
      let duration = hasExplicitDuration
        ? Math.max(1, Math.round(explicitDuration))
        : Math.max(1, Number(voiceMedia.duration || 3));

      if (typeof ctx.prepareNtRecordPath === "function") {
        const prepared = await ctx.prepareNtRecordPath(voiceMedia);
        if (prepared && typeof prepared === "object") {
          if (prepared.localPath) finalPath = String(prepared.localPath);
          if (prepared.fileName) fileName = String(prepared.fileName);
          if (prepared.md5HexStr) md5HexStr = String(prepared.md5HexStr);
          if (prepared.fileSize) fileSize = Number(prepared.fileSize);
          if (!hasExplicitDuration && Number(prepared.duration) > 0) {
            duration = Math.max(1, Math.round(Number(prepared.duration)));
          }
          if (Number(prepared.formatType) > 0) formatType = Number(prepared.formatType);
          if (Array.isArray(prepared.waveAmplitudes) && prepared.waveAmplitudes.length > 0) {
            waveAmplitudes = prepared.waveAmplitudes;
          }
        } else if (typeof prepared === "string" && prepared) {
          finalPath = prepared;
          fileName = path.basename(prepared);
        }
      }

      elements.push({
        elementType: 4,
        elementId: "",
        pttElement: {
          fileName: fileName || path.basename(finalPath),
          filePath: finalPath,
          md5HexStr,
          fileSize: String(fileSize),
          duration,
          formatType,
          voiceType: 1,
          voiceChangeType: Number(data.magic || 0),
          canConvert2Text: true,
          fileId: 0,
          fileUuid: "",
          text: "",
          waveAmplitudes,
          playState: 0,
          autoConvertText: 0,
          waveform: "",
          translateStatus: 0,
          transferStatus: 0,
          progress: 0,
          invalidState: 0,
          pttFlag: 0,
          fileSubId: "",
          fileBizId: null,
          import_rich_media_context: "",
          storeID: 0,
          storeId: "0",
          otherBusinessInfo: {
            aiVoiceType: 0,
            aiVoiceInfo: 0,
          },
          isAIVoiceType: 0,
          isInApplicationPath: null,
        },
      });
      continue;
    }

    if (type === "video") {
      const src = pickMediaSource(data);
      const media =
        typeof ctx.resolveMediaSource === "function"
          ? await ctx.resolveMediaSource(src, { kind: "video", preferredExt: ".mp4" })
          : await resolveMediaSource(src, {
              tempDir: ctx.tempDir,
              preferredExt: ".mp4",
              maxMediaBytes: ctx.maxMediaBytes,
              allowPrivateUrls: ctx.allowPrivateUrls,
              allowPrivateMediaUrls: ctx.allowPrivateMediaUrls,
              allowArbitraryLocalFiles: ctx.allowArbitraryLocalFiles,
              allowedFileDirs: ctx.allowedFileDirs,
            });
      trackTempMedia(media);

      const thumbInfo = await buildVideoThumbnail(media, data, ctx);
      if (thumbInfo.thumbMedia) {
        trackTempMedia(thumbInfo.thumbMedia);
      }

      let finalVideoPath = media.localPath;
      let finalVideoName = media.fileName;
      let finalVideoMd5 = media.md5HexStr;
      let finalVideoSize = media.fileSize;
      let finalThumbPath = thumbInfo.localPath;
      let finalThumbMd5 = thumbInfo.md5HexStr;
      let finalThumbSize = thumbInfo.fileSize;
      const explicitDuration = Number(data.duration);
      const fileTime =
        Number.isFinite(explicitDuration) && explicitDuration > 0
          ? Math.max(1, Math.round(explicitDuration))
          : thumbInfo.probedDuration > 0
          ? thumbInfo.probedDuration
          : 5;

      if (typeof ctx.prepareNtVideoPath === "function") {
        const prepared = await ctx.prepareNtVideoPath(media, thumbInfo);
        if (prepared && typeof prepared === "object") {
          if (prepared.videoPath) finalVideoPath = String(prepared.videoPath);
          if (prepared.fileName) finalVideoName = String(prepared.fileName);
          if (prepared.videoMd5) finalVideoMd5 = String(prepared.videoMd5);
          if (prepared.fileSize) finalVideoSize = Number(prepared.fileSize);
          if (prepared.thumbPath) finalThumbPath = String(prepared.thumbPath);
          if (prepared.thumbMd5) finalThumbMd5 = String(prepared.thumbMd5);
          if (prepared.thumbSize) finalThumbSize = Number(prepared.thumbSize);
        }
      }

      const thumbPathMap = new Map();
      if (finalThumbPath) {
        thumbPathMap.set(0, finalThumbPath);
      }

      elements.push({
        elementType: 5,
        elementId: "",
        videoElement: {
          filePath: finalVideoPath,
          fileName: finalVideoName,
          videoMd5: finalVideoMd5,
          thumbMd5: finalThumbMd5 || "",
          fileTime,
          thumbSize: Number(finalThumbSize || 0),
          fileFormat: 2,
          fileSize: String(finalVideoSize),
          thumbWidth: thumbInfo.width || 480,
          thumbHeight: thumbInfo.height || 270,
          busiType: 0,
          subBusiType: 0,
          thumbPath: thumbPathMap,
          transferStatus: 0,
          progress: 0,
          invalidState: 0,
          fileUuid: "",
          fileSubId: "",
          fileBizId: null,
        },
      });
      continue;
    }

    if (type === "file") {
      const src = pickMediaSource(data);
      const preferredName = data.name || data.file_name || undefined;
      const media =
        typeof ctx.resolveMediaSource === "function"
          ? await ctx.resolveMediaSource(src, { kind: "file", preferredName })
          : await resolveMediaSource(src, {
              tempDir: ctx.tempDir,
              preferredName,
              maxMediaBytes: ctx.maxMediaBytes,
              allowPrivateUrls: ctx.allowPrivateUrls,
              allowPrivateMediaUrls: ctx.allowPrivateMediaUrls,
              allowArbitraryLocalFiles: ctx.allowArbitraryLocalFiles,
              allowedFileDirs: ctx.allowedFileDirs,
            });
      trackTempMedia(media);
      elements.push({
        elementType: 3,
        elementId: "",
        fileElement: {
          fileMd5: media.md5HexStr,
          fileName: preferredName || media.fileName,
          filePath: media.localPath,
          fileSize: String(media.fileSize),
          picHeight: 0,
          picWidth: 0,
          picThumbPath: new Map(),
          expireTime: "0",
          file10MMd5: "",
          fileSha: "",
          fileSha3: "",
          videoDuration: 0,
          transferStatus: 0,
          progress: 0,
          invalidState: 0,
          fileUuid: "",
          fileSubId: "",
          thumbFileSize: 0,
          fileBizId: null,
        },
      });
      continue;
    }

    if (type === "share") {
      const shareUrl = String(data.url ?? "").trim();
      const shareTitle = String(data.title ?? shareUrl).trim();
      const shareContent = String(data.content ?? "");
      const shareImage = String(data.image ?? "");
      if (shareUrl) {
        elements.push({
          elementType: 10,
          elementId: "",
          arkElement: {
            bytesData: JSON.stringify({
              app: "com.tencent.structmsg",
              view: "news",
              prompt: shareTitle,
              meta: {
                news: {
                  title: shareTitle,
                  desc: shareContent,
                  jumpUrl: shareUrl,
                  preview: shareImage,
                },
              },
            }),
            linkInfo: null,
            subElementType: null,
          },
        });
      }
      continue;
    }

    if (type === "json") {
      let jsonStr;
      if (typeof data.data === "string") {
        jsonStr = data.data;
      } else if (data.data && typeof data.data === "object" && !Array.isArray(data.data)) {
        jsonStr = JSON.stringify(data.data);
      } else if (data.data === undefined && Object.keys(data).length > 0) {
        jsonStr = JSON.stringify(data);
      } else {
        jsonStr = JSON.stringify(data.data || {});
      }
      elements.push({
        elementType: 10,
        elementId: "",
        arkElement: {
          bytesData: jsonStr,
          linkInfo: null,
          subElementType: null,
        },
      });
      continue;
    }

    if (type === "redbag" || type === "wallet" || type === "qqwallet" || type === "red_packet") {
      const rbTitle = String(data.title || data.wording || data.wish || "").trim();
      const rbLabel = rbTitle && rbTitle !== "QQ红包" ? `[QQ红包] ${rbTitle}` : "[QQ红包]";
      elements.push({
        elementType: 1,
        elementId: "",
        textElement: {
          content: rbLabel,
          atType: 0,
          atUid: "",
          atTinyId: "",
          atNtUid: "",
        },
      });
      continue;
    }

    if (type === "poke") {
      const targetQq = data.qq || data.id || data.user_id;
      sideEffects.push({
        type: "poke",
        qq: targetQq ? Number(targetQq) : undefined,
        pokeType: Number(data.type || 1),
        pokeId: Number(data.id || 1),
      });
      continue;
    }
  }

  const pokeTargets = sideEffects.filter((s) => s.type === "poke");
  return { elements, sideEffects, pokeTargets, cleanupCallbacks, tempFiles };
}

module.exports = {
  buildNtPicUrl,
  buildNtMarketFaceUrl,
  buildNtRecordUri,
  stripTransientNtMedia,
  ntMsgToOneBotSegments,
  pickMediaSource,
  oneBotSegmentsToNtElements,
};
