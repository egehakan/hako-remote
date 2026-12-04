/** An iPhone or an iPad, the latter also when it says it is a Mac. */
export const IOS =
  /iPad|iPhone|iPod/.test(navigator.userAgent) ||
  (navigator.userAgent.includes("Macintosh") && navigator.maxTouchPoints > 1);

/** A Mac, an iPad or an iPhone: where Option and Command edit text as macOS does. */
export const APPLE = IOS || navigator.userAgent.includes("Macintosh");
