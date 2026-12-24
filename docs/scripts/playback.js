(() => {
  const { StreamRevealEngine, StreamFadeController, FollowTrajectoryController, getStreamFrameCoordinator } =
    window.RikkaMotion;
  const clock = getStreamFrameCoordinator();
  const reduced = matchMedia("(prefers-reduced-motion: reduce)");

  // Irregular arrival is deliberate. Only the incoming text is scripted.
  // Timing, grapheme boundaries, ink and scrolling run through the desktop code.
  function createPlayer(root, options) {
    const ink = root.querySelector(".ink-tail");
    const text = document.createTextNode("");
    const raw = root.querySelector(".raw-tail");
    const clip = root.querySelector(".ink-clip");
    const button = root.querySelector("[data-play]");
    const follow = root.querySelector("[data-follow]");
    const speed = root.querySelector("[data-speed]");
    const progress = root.querySelector(".meter");
    ink.replaceChildren(text);
    let stream,
      fade,
      trajectory,
      snapshot,
      source,
      chars,
      maxWidth,
      floor = 0,
      top = 0;
    let nextPos,
      elapsed,
      index,
      due,
      count,
      started = false,
      userPaused = false,
      followOutput = true;
    let unsubscribe,
      inView = false,
      ended = false,
      fast = false;
    let previousPacket = 0,
      burstAt = -1000,
      lastScrollTop = 0;
    const schedule = [145, 205, 80, 345, 110, 205, 155, 430, 55, 200, 280, 120, 230, 175, 90, 320, 135];
    const packetSize = [8, 5, 9, 3, 12, 5, 6, 8, 15, 6, 2, 12, 8, 6, 8, 3, 14];
    function showState() {
      root.dataset.status = ended ? "ended" : userPaused ? "paused" : "playing";
      const labels = document.documentElement.lang === "en" ? ["Replay", "Play", "Pause"] : ["重播", "播放", "暂停"];
      button?.setAttribute("aria-label", labels[ended ? 0 : userPaused ? 1 : 2]);
      if (follow) follow.hidden = followOutput;
    }
    function stopClock() {
      unsubscribe?.();
      unsubscribe = null;
    }
    function prime(full = false) {
      stopClock();
      fade?.dispose();
      fade = null;
      elapsed = due = count = index = previousPacket = 0;
      burstAt = -1000;
      source = options.text();
      chars = Array.from(source);
      text.data = full ? source : "";
      if (raw) raw.textContent = text.data;
      stream = new StreamRevealEngine(text.data, !full, 0);
      trajectory = new FollowTrajectoryController({ runwayPx: 32, runwayGuardPx: 2, minLagFloorPx: 10 });
      floor = top = lastScrollTop = 0;
      if (clip) clip.scrollTop = 0;
      if (progress) progress.style.transform = `scaleX(${full ? 1 : 0})`;
      followOutput = true;
      ended = full;
      userPaused = false;
      if (!full && !reduced.matches) {
        fade = StreamFadeController.create(ink);
        fade?.update(true, true, 55);
      }
      showState();
    }
    function resume() {
      if (!inView || document.hidden || ended || userPaused || unsubscribe) return;
      clock.markLayoutDirty();
      unsubscribe = clock.subscribe({
        read() {
          if (!clip) return;
          top = clip.scrollTop;
          maxWidth = clip.clientWidth;
          floor = Math.max(0, clip.scrollHeight - clip.clientHeight);
        },
        simulate(dt, growth) {
          elapsed += dt;
          if (elapsed >= due && count < chars.length) {
            const n = index % schedule.length;
            count = Math.min(
              chars.length,
              count + packetSize[n] * (fast ? 3 : 1) * (document.documentElement.lang === "en" ? 2 : 1),
            );
            stream.sync(chars.slice(0, count).join(""), count < chars.length, elapsed);
            due += schedule[n];
            index++;
          }
          snapshot = stream.step(growth, elapsed);
          if (clip && followOutput) {
            const frame = trajectory.step({
              dtMs: dt,
              floorPx: floor,
              scrollTopPx: top,
              revealedUnits: snapshot.cursor,
              speedCps: snapshot.speedCps,
              terminal: snapshot.phase === "done",
              reducedMotion: reduced.matches,
              columnWidthPx: maxWidth,
            });
            stream.setRevealScale(frame.revealScale);
            nextPos = Math.min(floor, frame.scrollTopPx);
          }
          return true;
        },
        write() {
          if (!snapshot) return;
          if (raw && count !== previousPacket) {
            raw.textContent = chars.slice(0, count).join("");
            if (document.activeElement !== raw.parentElement) {
              raw.parentElement.scrollTop = raw.parentElement.scrollHeight;
            }
            previousPacket = count;
            burstAt = elapsed;
          }
          if (raw) root.classList.toggle("receiving", elapsed - burstAt < 76);
          if (text.data !== snapshot.text) {
            text.data = snapshot.text;
            fade?.update(true, true, snapshot.speedCps);
            clock.markLayoutDirty();
            if (progress) progress.style.transform = `scaleX(${snapshot.cursor / source.length})`;
          }
          if (clip && followOutput && Math.abs(top - nextPos) > 0.1) {
            clip.scrollTop = nextPos;
            clock.markLayoutDirty();
          }
          if (snapshot.phase === "done" && elapsed > due + 390) {
            ended = true;
            if (clip && followOutput) clip.scrollTop = clip.scrollHeight;
            fade?.update(true, false);
            stopClock();
            showState();
          }
        },
      });
    }
    function start() {
      prime();
      started = true;
      resume();
    }
    function setFollowing(enabled) {
      if (followOutput === enabled) return;
      followOutput = enabled;
      if (enabled) trajectory.reset(clip.scrollTop, clip.scrollHeight - clip.clientHeight);
      else stream.setRevealScale(1);
      clock.markLayoutDirty();
      showState();
    }
    // Track the actual scroll direction, including keyboard, thumb drags and touch.
    // Following advances downward, but can lag behind a growing bottom edge.
    clip?.addEventListener(
      "scroll",
      () => {
        const position = Math.max(0, clip.scrollTop);
        if (!followOutput || position < lastScrollTop) {
          const atBottom = clip.scrollHeight - clip.clientHeight - position <= 2;
          if (atBottom || !ended) setFollowing(atBottom);
        }
        lastScrollTop = position;
      },
      { passive: true },
    );
    function jumpToBottom() {
      clip.scrollTop = clip.scrollHeight;
      setFollowing(true);
      clip.focus({ preventScroll: true });
    }
    // A native smooth End scroll can land short as more lines arrive.
    clip?.addEventListener("keydown", (event) => {
      if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
      if (event.key === "End") {
        event.preventDefault();
        jumpToBottom();
      } else if (!ended && ["Home", "PageUp", "ArrowUp"].includes(event.key) && clip.scrollTop > 0) {
        setFollowing(false);
      }
    });
    follow?.addEventListener("click", jumpToBottom);
    button?.addEventListener("click", () => {
      if (ended || !started) return start();
      userPaused = !userPaused;
      if (userPaused) stopClock();
      else resume();
      showState();
    });
    speed?.addEventListener("click", () => {
      fast = !fast;
      speed.setAttribute("aria-pressed", String(fast));
      start();
    });
    new IntersectionObserver(
      ([entry]) => {
        inView = entry.isIntersecting;
        if (!inView) stopClock();
        else if (!started && !reduced.matches) start();
        else resume();
      },
      { threshold: 0.03 },
    ).observe(root);
    document.addEventListener("visibilitychange", () => (document.hidden ? stopClock() : resume()));
    document.addEventListener("localechange", () => {
      if (inView && !reduced.matches) start();
      else {
        started = false;
        prime(true);
      }
    });
    reduced.addEventListener("change", () => prime(true));
    prime(true);
    return { start, showFull: () => prime(true) };
  }
  window.RikkaPlayback = { createPlayer, reduced };
})();
