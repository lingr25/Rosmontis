// @ts-check
"use strict";

/**
 * Human Session Controller (`src/core/session_controller.js`)
 *
 * Standalone causal human-session state machine coordinating:
 * - Peer-affinity AIO serialization & switch cooldown via `CausalSessionScheduler`
 * - Tier 1 renderer session hooks / IPC commands with single-source state sync
 * - Transport-agnostic causal step runners (`runCausalActivateSteps`, `runCausalLeaveSteps`)
 * - Two-stage idle AIO exit (`aioIdleExitMs`) and window focus blur (`focusIdleBlurMs`)
 * - Bounded per-peer read/typing deduplication maps
 */

const { CausalSessionScheduler } = require("./session_scheduler");
const { BoundedMap, setBoundedMap } = require("./primitives");

/**
 * @param {Record<string, any>} [opts]
 */
async function runCausalLeaveSteps({
  shouldExitAio = false,
  shouldBlur = false,
  prevPeer = null,
  invokeNt,
  logger = null,
} = {}) {
  let exitedAio = false;
  let blurredWindow = false;

  if (shouldExitAio && prevPeer) {
    try {
      const exitList = [{ peer: prevPeer, option: 2 }];
      await invokeNt(
        "nodeIKernelMsgService/enterOrExitAio",
        { info_list: exitList },
        [exitList],
        { timeoutMs: 3000 }
      );
      exitedAio = true;
    } catch (err) {
      // Best-effort AIO exit during idle/leave fallback; proceed to optional blur step.
      logger?.debug?.("session_controller", err);
    }
  }

  if (shouldBlur) {
    try {
      const basePeer = { chatType: 0, peerUid: "", guildId: "" };
      await invokeNt(
        "nodeIKernelMsgService/setFocusOnBase",
        { peer: basePeer, ...basePeer },
        [basePeer],
        { timeoutMs: 3000 }
      );
      blurredWindow = true;
    } catch (err) {
      // Best-effort window blur during idle/leave fallback.
      logger?.debug?.("session_controller", err);
    }
  }

  return { fallback: true, exitedAio, blurredWindow };
}

/**
 * @param {Record<string, any>} [opts]
 */
async function runCausalActivateSteps({
  peer,
  peerKey,
  prevPeer,
  prevPeerKey,
  windowFocused = false,
  shouldMarkRead = false,
  shouldSendTyping = false,
  effEventType = 1,
  readToTypingDelayMs = 0,
  invokeNt,
  sleepUnref,
  logger = null,
} = {}) {
  const resolvedPeerKey =
    peerKey !== undefined && peerKey !== null && String(peerKey) !== ""
      ? String(peerKey)
      : `${Number(peer?.chatType || 1)}:${String(peer?.peerUid || "")}:${String(peer?.guildId || "")}`;
  const normPrevPeerKey = String(prevPeerKey || "");

  let didFocus = false;
  let focused = Boolean(windowFocused);
  if (!focused) {
    try {
      const focusPeer = {
        chatType: Number(peer?.chatType || 1),
        peerUid: String(peer?.peerUid || ""),
        guildId: String(peer?.guildId || ""),
      };
      await invokeNt(
        "nodeIKernelMsgService/setFocusOnBase",
        { peer: focusPeer, ...focusPeer },
        [focusPeer],
        { timeoutMs: 3000 }
      );
      didFocus = true;
      focused = true;
    } catch (err) {
      // Best-effort focus activation; continue with AIO/read/typing causal sequence.
      logger?.debug?.("session_controller", err);
    }
  } else {
    didFocus = true;
  }

  let exitedPreviousAio = false;
  const alreadyInAio = normPrevPeerKey === resolvedPeerKey;
  if (!alreadyInAio) {
    if (prevPeer && normPrevPeerKey) {
      try {
        const exitList = [{ peer: prevPeer, option: 2 }];
        await invokeNt(
          "nodeIKernelMsgService/enterOrExitAio",
          { info_list: exitList },
          [exitList],
          { timeoutMs: 3000 }
        );
        exitedPreviousAio = true;
      } catch (err) {
        // Best-effort exit of previous AIO before entering target peer AIO.
        logger?.debug?.("session_controller", err);
      }
    }
    try {
      const enterList = [{ peer, option: 1 }];
      await invokeNt(
        "nodeIKernelMsgService/enterOrExitAio",
        { info_list: enterList },
        [enterList],
        { timeoutMs: 3000 }
      );
    } catch (err) {
      // Best-effort enter target AIO; continue with read/typing steps.
      logger?.debug?.("session_controller", err);
    }
  }

  let didMarkRead = false;
  let didSendTyping = false;

  if (shouldMarkRead) {
    try {
      await invokeNt(
        "nodeIKernelMsgService/setMsgRead",
        { peer },
        [peer],
        { timeoutMs: 3000 }
      );
      didMarkRead = true;
    } catch (err) {
      // Best-effort read receipt in fallback session activation.
      logger?.debug?.("session_controller", err);
    }
  }

  if (shouldMarkRead && shouldSendTyping && readToTypingDelayMs > 0) {
    if (typeof sleepUnref === "function") {
      await sleepUnref(readToTypingDelayMs);
    } else {
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, readToTypingDelayMs);
        if (typeof timer.unref === "function") timer.unref();
      });
    }
  }

  if (shouldSendTyping) {
    const resolvedEventType = Number(effEventType ?? 1);
    const resolvedChatType = Number(peer?.chatType || 1);
    const resolvedPeerUid = String(peer?.peerUid || "");
    try {
      await invokeNt(
        "nodeIKernelMsgService/sendShowInputStatusReq",
        {
          chatType: resolvedChatType,
          eventType: resolvedEventType,
          peerUid: resolvedPeerUid,
        },
        [resolvedChatType, resolvedEventType, resolvedPeerUid],
        { timeoutMs: 3000 }
      );
      didSendTyping = true;
    } catch (err) {
      // Best-effort typing indicator in fallback session activation.
      logger?.debug?.("session_controller", err);
    }
  }

  return {
    fallback: true,
    alreadyInAio,
    exitedPreviousAio,
    setFocusOnBase: didFocus,
    markRead: didMarkRead,
    sendTyping: didSendTyping,
    focused,
  };
}

class HumanSessionController {
  /**
   * @param {Record<string, any>} [opts]
   */
  constructor({
    getConfig,
    config,
    invokeNt,
    canInvokeRenderer,
    invokeRendererCommand,
    getRendererHooks,
    logger,
  } = {}) {
    this._getConfig =
      typeof getConfig === "function"
        ? getConfig
        : () => (config && typeof config === "object" ? config : {});
    this._invokeNt =
      typeof invokeNt === "function" ? invokeNt : async () => undefined;
    this._canInvokeRenderer =
      typeof canInvokeRenderer === "function" ? canInvokeRenderer : () => false;
    this._invokeRendererCommand =
      typeof invokeRendererCommand === "function"
        ? invokeRendererCommand
        : async () => null;
    this._getRendererHooks =
      typeof getRendererHooks === "function"
        ? getRendererHooks
        : () => ({ simulateSession: null, leaveSession: null });
    this.logger = logger || null;

    /** @type {any} */
    this.activeAioPeer = null;
    this.activeAioPeerKey = "";
    this.aioActivationSeq = 0;
    this.windowFocused = false;
    this.interactionSeq = 0;
    /** @type {NodeJS.Timeout | null} */
    this.aioIdleTimer = null;
    /** @type {NodeJS.Timeout | null} */
    this.focusBlurTimer = null;
    this.recentReadByPeer = new BoundedMap(2000);
    this.recentTypingByPeer = new BoundedMap(2000);

    const initCfg = this._getConfig() || {};
    this._lastCfgSwitchCooldown = initCfg.aioSwitchCooldownMs;
    this._lastCfgEnforceCooldown = initCfg.enforceSwitchCooldownOnSend;
    this._lastCfgQueueTimeout = initCfg.outboundQueueTimeoutMs;
    this._lastCfgMaxQueueSize = initCfg.outboundMaxQueueSize;
    this.scheduler = new CausalSessionScheduler({
      getActivePeerKey: () => this.activeAioPeerKey,
      switchCooldownMs: initCfg.aioSwitchCooldownMs ?? 800,
      enforceHardCooldownOnExplicit: Boolean(initCfg.enforceSwitchCooldownOnSend),
      defaultQueueTimeoutMs: initCfg.outboundQueueTimeoutMs ?? 25000,
      maxQueueSize: initCfg.outboundMaxQueueSize ?? 128,
      logger: this.logger,
    });
  }

  _syncSchedulerConfig(cfg) {
    if (!cfg || typeof cfg !== "object") return;
    if (cfg.aioSwitchCooldownMs !== this._lastCfgSwitchCooldown) {
      this._lastCfgSwitchCooldown = cfg.aioSwitchCooldownMs;
      const raw = Number(cfg.aioSwitchCooldownMs ?? 800);
      if (Number.isFinite(raw) && raw >= 0) {
        this.scheduler.switchCooldownMs = raw;
      }
    }
    if (cfg.enforceSwitchCooldownOnSend !== this._lastCfgEnforceCooldown) {
      this._lastCfgEnforceCooldown = cfg.enforceSwitchCooldownOnSend;
      this.scheduler.enforceHardCooldownOnExplicit = Boolean(cfg.enforceSwitchCooldownOnSend);
    }
    if (cfg.outboundQueueTimeoutMs !== this._lastCfgQueueTimeout) {
      this._lastCfgQueueTimeout = cfg.outboundQueueTimeoutMs;
      const rawTimeout = Number(cfg.outboundQueueTimeoutMs ?? 25000);
      if (Number.isFinite(rawTimeout) && rawTimeout >= 0) {
        this.scheduler.defaultQueueTimeoutMs = Math.floor(rawTimeout);
      }
    }
    if (cfg.outboundMaxQueueSize !== this._lastCfgMaxQueueSize) {
      this._lastCfgMaxQueueSize = cfg.outboundMaxQueueSize;
      const rawCap = Number(cfg.outboundMaxQueueSize ?? 128);
      if (Number.isFinite(rawCap) && rawCap >= 0) {
        this.scheduler.maxQueueSize = Math.floor(rawCap);
      }
    }
  }

  /**
   * @param {() => Promise<any>} fn
   * @param {Record<string, any>} [options]
   */
  withLock(fn, options = {}) {
    this._syncSchedulerConfig(this._getConfig());
    const opts = options && typeof options === "object" ? options : {};
    return this.scheduler.runExclusive(opts.peerKey || "", fn, opts);
  }

  clearIdleTimers() {
    if (this.aioIdleTimer) {
      clearTimeout(this.aioIdleTimer);
      this.aioIdleTimer = null;
    }
    if (this.focusBlurTimer) {
      clearTimeout(this.focusBlurTimer);
      this.focusBlurTimer = null;
    }
  }

  reset({ resetRenderer = false } = {}) {
    this.interactionSeq += 1;
    this.clearIdleTimers();
    this.scheduler.dispose();
    this.activeAioPeer = null;
    this.activeAioPeerKey = "";
    this.aioActivationSeq = 0;
    this.windowFocused = false;
    this.recentReadByPeer.clear();
    this.recentTypingByPeer.clear();
    if (resetRenderer && this._canInvokeRenderer()) {
      Promise.resolve(this._invokeRendererCommand("resetSession", {}, 5000)).catch((err) => {
        this.logger?.debug?.("session_controller", err);
      });
    }
  }

  touchActivity() {
    this.interactionSeq += 1;
    const seq = this.interactionSeq;
    this.clearIdleTimers();
    const cfg = this._getConfig() || {};
    if (cfg.humanSimulation === false) return;

    const aioIdleMs = Number(cfg.aioIdleExitMs ?? 45000);
    if (aioIdleMs > 0) {
      this.aioIdleTimer = setTimeout(() => {
        this.aioIdleTimer = null;
        if (seq !== this.interactionSeq || !this.activeAioPeer) return;
        this.withLock(async () => {
          if (seq !== this.interactionSeq || !this.activeAioPeer) return;
          await this.leaveUnlocked({ exitAio: true, blurWindow: false });
        }).catch((err) => {
          this.logger?.debug?.("session_controller", err);
        });
      }, aioIdleMs);
      if (typeof this.aioIdleTimer.unref === "function") this.aioIdleTimer.unref();
    }

    const focusBlurMs = Number(cfg.focusIdleBlurMs ?? 300000);
    if (focusBlurMs > 0) {
      this.focusBlurTimer = setTimeout(() => {
        this.focusBlurTimer = null;
        if (seq !== this.interactionSeq || (!this.windowFocused && !this.activeAioPeer)) {
          return;
        }
        this.withLock(async () => {
          if (seq !== this.interactionSeq || (!this.windowFocused && !this.activeAioPeer)) {
            return;
          }
          await this.leaveUnlocked({ exitAio: true, blurWindow: true });
        }).catch((err) => {
          this.logger?.debug?.("session_controller", err);
        });
      }, focusBlurMs);
      if (typeof this.focusBlurTimer.unref === "function") this.focusBlurTimer.unref();
    }
  }

  _commitLeftState({ shouldExitAio, shouldBlur }) {
    if (shouldExitAio) {
      this.activeAioPeer = null;
      this.activeAioPeerKey = "";
    }
    if (shouldBlur) {
      this.windowFocused = false;
    }
  }

  async leaveUnlocked({ exitAio = true, blurWindow = false } = {}) {
    const shouldExitAio = Boolean(exitAio && this.activeAioPeer && this.activeAioPeerKey);
    const shouldBlur = Boolean(blurWindow && this.windowFocused);
    if (!shouldExitAio && !shouldBlur) {
      return { exitedAio: false, blurredWindow: false };
    }

    const leaveOpts = {
      exitAio: shouldExitAio,
      blurWindow: shouldBlur,
      knownActivePeer: this.activeAioPeer,
      knownActivePeerKey: this.activeAioPeerKey,
      knownFocused: this.windowFocused,
    };

    const hooks = this._getRendererHooks() || {};
    if (typeof hooks.leaveSession === "function") {
      try {
        const res = await hooks.leaveSession(leaveOpts);
        if (res !== undefined && res !== null) {
          this._commitLeftState({ shouldExitAio, shouldBlur });
          return res;
        }
      } catch (err) {
        // Renderer hook failed; fall through to IPC command or direct kernel steps.
        this.logger?.debug?.("session_controller", err);
      }
    }

    if (this._canInvokeRenderer()) {
      try {
        const res = await this._invokeRendererCommand("leaveSession", { opts: leaveOpts }, 8000);
        if (res && typeof res === "object" && ("exitedAio" in res || "blurredWindow" in res)) {
          this._commitLeftState({ shouldExitAio, shouldBlur });
          return res;
        }
      } catch (err) {
        // Renderer IPC command failed; fall through to direct kernel leave steps.
        this.logger?.debug?.("session_controller", err);
      }
    }

    const prevPeer = this.activeAioPeer;
    this._commitLeftState({ shouldExitAio, shouldBlur });
    return await runCausalLeaveSteps({
      shouldExitAio,
      shouldBlur,
      prevPeer,
      invokeNt: this._invokeNt,
      logger: this.logger,
    });
  }

  async leave(opts) {
    return this.withLock(() => this.leaveUnlocked(opts));
  }

  _commitActivatedState({
    peer,
    peerKey,
    prevPeerKey,
    shouldMarkRead,
    shouldSendTyping,
    effEventType,
    res,
  }) {
    this.windowFocused = res?.focused !== undefined ? Boolean(res.focused) : true;
    this.activeAioPeer = peer;
    this.activeAioPeerKey = peerKey;
    this.aioActivationSeq = (this.aioActivationSeq || 0) + 1;
    if (prevPeerKey !== this.activeAioPeerKey) {
      this.scheduler.recordSwitch(this.activeAioPeerKey);
    }
    if (shouldMarkRead && res?.markRead !== false) {
      setBoundedMap(this.recentReadByPeer, peerKey, Date.now());
    }
    if (shouldSendTyping && effEventType === 1 && res?.sendTyping !== false) {
      setBoundedMap(this.recentTypingByPeer, peerKey, Date.now());
    }
    if (res?.sendTypingError) {
      this.logger?.warnThrottled?.(
        "session.sendShowInputStatusReq",
        `sendShowInputStatusReq failed: ${String(res.sendTypingError).slice(0, 200)}`,
        60000
      );
    }
    this.touchActivity();
    return res;
  }

  /**
   * @param {Record<string, any>} [opts]
   */
  async activateUnlocked(opts = {}) {
    const peer = {
      chatType: Number(opts?.chatType || 1),
      peerUid: String(opts?.peerUid || ""),
      guildId: String(opts?.guildId || ""),
    };
    if (!peer.peerUid) return null;

    const cfg = this._getConfig() || {};
    this._syncSchedulerConfig(cfg);

    const peerKey = `${peer.chatType}:${peer.peerUid}:${peer.guildId}`;
    const prevPeer = this.activeAioPeer;
    const prevPeerKey = this.activeAioPeerKey;
    const switchDecision = this.scheduler.shouldAllowSwitch(peerKey, {
      advisory: Boolean(opts?.advisory),
    });
    if (!switchDecision.allowed) {
      return {
        skippedByCooldown: true,
        activeAioPeer: this.activeAioPeer,
        activeAioPeerKey: this.activeAioPeerKey,
        focused: this.windowFocused,
      };
    }
    if (typeof switchDecision.waitMs === "number" && switchDecision.waitMs > 0) {
      await this.scheduler.sleepUnref(switchDecision.waitMs);
    }

    const now = Date.now();
    const dedupeMs = Number(opts?.dedupeWindowMs ?? cfg?.dedupeWindowMs ?? 5000);
    const effEventType = Number(opts?.eventType ?? 1);
    const shouldMarkRead =
      Boolean(opts?.markRead) && now - (this.recentReadByPeer.get(peerKey) || 0) >= dedupeMs;
    const shouldSendTyping =
      Boolean(opts?.sendTyping && peer.chatType === 1) &&
      (Boolean(opts?.bypassTypingDedupe) ||
        effEventType !== 1 ||
        now - (this.recentTypingByPeer.get(peerKey) || 0) >= dedupeMs);
    const delaySpec =
      opts?.readToTypingDelayMs !== undefined
        ? opts.readToTypingDelayMs
        : cfg.humanReadToTypingDelayMs;
    const readToTypingDelayMs =
      shouldMarkRead && shouldSendTyping
        ? this.scheduler.computeDelayMs(delaySpec, 0)
        : 0;

    const effectiveOpts = {
      ...opts,
      chatType: peer.chatType,
      peerUid: peer.peerUid,
      guildId: peer.guildId,
      markRead: shouldMarkRead,
      sendTyping: shouldSendTyping,
      readToTypingDelayMs,
      eventType: effEventType,
      dedupeWindowMs: dedupeMs,
      bypassDedupe: true,
      knownActivePeer: this.activeAioPeer,
      knownActivePeerKey: this.activeAioPeerKey,
      knownFocused: this.windowFocused,
    };

    const hooks = this._getRendererHooks() || {};
    if (typeof hooks.simulateSession === "function") {
      try {
        const res = await hooks.simulateSession(effectiveOpts);
        if (res !== undefined && res !== null) {
          return this._commitActivatedState({
            peer,
            peerKey,
            prevPeerKey,
            shouldMarkRead,
            shouldSendTyping,
            effEventType,
            res,
          });
        }
      } catch (err) {
        // Renderer hook failed; fall through to IPC command or direct kernel steps.
        this.logger?.debug?.("session_controller", err);
      }
    }

    const directTypingInvoker =
      typeof opts?.directTypingInvoker === "function" ? opts.directTypingInvoker : null;
    if (
      directTypingInvoker &&
      Boolean(opts?.sendTyping && peer.chatType === 1) &&
      this._canInvokeRenderer()
    ) {
      /** @type {Record<string, any>} */
      const directRes = {
        directTypingFastPath: true,
        alreadyInAio: prevPeerKey === peerKey,
        markRead: false,
        focused: this.windowFocused,
      };
      if (shouldMarkRead) {
        try {
          await this._invokeNt(
            "nodeIKernelMsgService/setMsgRead",
            { peer },
            [peer],
            { timeoutMs: 3000 }
          );
          directRes.markRead = true;
        } catch (readErr) {
          this.logger?.debug?.("session_controller.directMarkRead", readErr);
        }
        if (directRes.markRead && shouldSendTyping && readToTypingDelayMs > 0) {
          await this.scheduler.sleepUnref(readToTypingDelayMs);
        }
      }
      if (shouldSendTyping) {
        try {
          const typingRes = await directTypingInvoker(peer, effEventType);
          directRes.sendTypingResult = typingRes;
          if (
            typingRes &&
            typeof typingRes === "object" &&
            typeof typingRes.result === "number" &&
            typingRes.result !== 0
          ) {
            directRes.sendTyping = false;
            directRes.sendTypingError = `result=${typingRes.result}${typingRes.errMsg ? ` errMsg=${typingRes.errMsg}` : ""}`;
          } else {
            directRes.sendTyping = true;
          }
        } catch (typingErr) {
          directRes.sendTyping = false;
          directRes.sendTypingError = String(typingErr?.message || typingErr);
          this.logger?.debug?.("session_controller.directTyping", typingErr);
        }
      } else {
        directRes.sendTypingSkipped = true;
      }
      if (shouldMarkRead && directRes.markRead) {
        setBoundedMap(this.recentReadByPeer, peerKey, Date.now());
      }
      if (effEventType === 1 && directRes.sendTyping === true) {
        setBoundedMap(this.recentTypingByPeer, peerKey, Date.now());
      }
      if (directRes.sendTypingError) {
        this.logger?.warnThrottled?.(
          "session.sendShowInputStatusReq",
          `sendShowInputStatusReq failed: ${String(directRes.sendTypingError).slice(0, 200)}`,
          60000
        );
      }
      this.touchActivity();
      return directRes;
    }

    if (this._canInvokeRenderer()) {
      try {
        const res = await this._invokeRendererCommand(
          "simulateSession",
          { opts: effectiveOpts },
          10000
        );
        if (res && typeof res === "object" && ("enterOrExitAio" in res || "alreadyInAio" in res)) {
          return this._commitActivatedState({
            peer,
            peerKey,
            prevPeerKey,
            shouldMarkRead,
            shouldSendTyping,
            effEventType,
            res,
          });
        }
      } catch (err) {
        // Renderer IPC command failed; fall through to direct kernel activate steps.
        this.logger?.debug?.("session_controller", err);
      }
    }

    const fallbackRes = await runCausalActivateSteps({
      peer,
      peerKey,
      prevPeer,
      prevPeerKey,
      windowFocused: this.windowFocused,
      shouldMarkRead,
      shouldSendTyping,
      effEventType,
      readToTypingDelayMs,
      invokeNt: this._invokeNt,
      sleepUnref: (ms) => this.scheduler.sleepUnref(ms),
      logger: this.logger,
    });
    return this._commitActivatedState({
      peer,
      peerKey,
      prevPeerKey,
      shouldMarkRead,
      shouldSendTyping,
      effEventType,
      res: fallbackRes,
    });
  }

  /**
   * @param {Record<string, any>} [opts]
   */
  async simulate(opts = {}) {
    const peerKey = opts?.peerUid
      ? `${Number(opts.chatType || 1)}:${String(opts.peerUid)}:${String(opts.guildId || "")}`
      : "";
    return this.withLock(() => this.activateUnlocked(opts), {
      peerKey,
      advisory: Boolean(opts?.advisory),
    });
  }
}

module.exports = {
  HumanSessionController,
  runCausalActivateSteps,
  runCausalLeaveSteps,
};
