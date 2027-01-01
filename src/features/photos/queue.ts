// Thrown when the line is full. The visitor is asked to try again in a moment.
export class QueueFull extends Error {}

// Lets at most `running` jobs work at the same time. The next ones wait in line, in order, and
// once `waiting` of them already wait, a new one is refused right away.
export function createQueue(running: number, waiting: number) {
  let active = 0;
  const line: (() => void)[] = [];

  return async function run<T>(job: () => Promise<T>): Promise<T> {
    if (active < running) {
      active++;
    } else {
      if (line.length >= waiting) throw new QueueFull("too many jobs waiting");
      // A finished job hands its place over, so `active` doesn't change here.
      await new Promise<void>((go) => line.push(go));
    }
    try {
      return await job();
    } finally {
      const next = line.shift();
      if (next) next();
      else active--;
    }
  };
}
