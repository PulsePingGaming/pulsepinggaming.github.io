export function createSmashSessionController({
  startGame,
  finishGame,
  getProfile,
  getUserId,
  isGuest,
  sendToGame,
  onSessionStart = () => {},
  onResult = () => {},
  onError = () => {}
}) {
  let session = null;
  let starting = null;
  let startingLevel = 0;
  let finishing = null;
  let pendingLevel = 0;
  const finishedLevels = new Set();

  function send(type, details) {
    sendToGame({ type, ...details });
  }

  async function startLevel(level) {
    if (!Number.isInteger(level) || level < 1 || level > 1000) return;
    if (isGuest()) {
      session = null;
      send("play-ready", { level, mode: "guest" });
      return;
    }

    const userId = getUserId();
    if (!userId) {
      send("session-blocked", { level, reason: "Sign in to start a reward session. Guests can play without rewards." });
      return;
    }
    if (session && session.userId !== userId) session = null;
    if (session?.level === level) {
      send("session-ready", { level, mode: session.mode });
      return;
    }
    if (finishing) {
      pendingLevel = level;
      return;
    }
    if (starting) {
      if (level !== startingLevel) pendingLevel = level;
      return;
    }

    const mode = level === Number(getProfile()?.smashLevel) ? "reward" : "practice";
    session = null;
    const request = (async () => {
      try {
        const result = await startGame({ game: mode === "reward" ? "smash" : "smash-practice" });
        const sessionId = result?.data?.sessionId;
        const serverLevel = result?.data?.level;
        if (typeof sessionId !== "string" || !Number.isInteger(serverLevel) || serverLevel < 1 || serverLevel > 1000) {
          throw new Error("The server did not return a valid game session.");
        }
        const sessionLevel = mode === "reward" ? serverLevel : level;
        session = { id: sessionId, userId, level: sessionLevel, mode };
        onSessionStart({ level: sessionLevel, mode });
        if (mode === "reward" && serverLevel !== level) {
          send("set-level", { level: serverLevel });
        } else {
          send("session-ready", { level: sessionLevel, mode });
        }
      } catch (error) {
        send("session-blocked", { level, reason: error?.message || "A server game session is required." });
        onError(error);
      }
    })();
    startingLevel = level;
    starting = request;
    await request;
    starting = null;
    startingLevel = 0;
    const nextLevel = pendingLevel;
    pendingLevel = 0;
    if (nextLevel) await startLevel(nextLevel);
  }

  async function finishLevel(level, count) {
    if (!Number.isInteger(level) || !Number.isInteger(count) || count < 1 || count > 3) return;
    if (isGuest()) return;
    const userId = getUserId();
    if (session && session.userId !== userId) session = null;
    if (!session || session.level !== level) {
      if (finishedLevels.has(`${userId}:${level}`)) return;
      send("session-blocked", { level, reason: "No active server session. Restart this level to try again." });
      return;
    }
    if (finishing) return finishing;
    const current = session;
    const request = (async () => {
      try {
        const result = await finishGame({ sessionId: current.id, score: count });
        finishedLevels.add(`${current.userId}:${level}`);
        if (session?.id === current.id) session = null;
        onResult({ mode: current.mode, data: result.data });
        send("session-complete", { level, mode: current.mode, amount: Number(result.data?.amount) || 0 });
      } catch (error) {
        if (["already-exists", "functions/already-exists"].includes(error?.code)) {
          finishedLevels.add(`${current.userId}:${level}`);
          if (session?.id === current.id) session = null;
          return;
        }
        send("session-blocked", { level, reason: error?.message || "The server could not verify this game session." });
        onError(error);
      }
    })();
    finishing = request;
    await request;
    finishing = null;
    const nextLevel = pendingLevel;
    pendingLevel = 0;
    if (nextLevel) await startLevel(nextLevel);
  }

  return { startLevel, finishLevel };
}
