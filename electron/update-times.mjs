// How long the installed app waits before it looks for a new version again: 30 minutes. After a check or a download that
// failed it waits longer each time, up to 4 hours, so a broken connection doesn't download the same file over and over.

const HALF_HOUR = 30 * 60 * 1000;
const FOUR_HOURS = 4 * 60 * 60 * 1000;
export const nextCheck = (failed = 0) => Math.min(FOUR_HOURS, HALF_HOUR * 2 ** failed);
