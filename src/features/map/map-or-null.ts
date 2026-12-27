// Runs the code that makes a map and answers null if it throws. Apart from setup.ts, so it can be
// tested without MapLibre, which only loads in a browser.
export function mapOrNull<T>(make: () => T): T | null {
  try {
    return make();
  } catch (err) {
    console.error("map not shown", err);
    return null;
  }
}
