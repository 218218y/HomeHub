/** @typedef {import('./archive-timeline-model.js').Clip} Clip */
/** @typedef {{day: string, clips: readonly Clip[], people: readonly number[]}} KnownDay */
/** @typedef {{clips?: readonly Clip[], people?: readonly number[], clipsDue: number, peopleDue: number}} Entry */

// Markers come from the cloud and take seconds. The page may show several cameras,
// and the browser's few connections are needed for the recordings themselves.
/** @type {Promise<unknown>} */
let cloudTurn = Promise.resolve();
/** @template T @param {() => Promise<T>} read @returns {Promise<T>} */
function oneAtATime(read) {
  const result = cloudTurn.then(read);
  cloudTurn = result.catch(() => {});
  return result;
}

/** Recording days around the selected one, so that dragging across midnight
 * shows real coverage and markers before a day is chosen. The caller lists the
 * days it needs with the closest first. Saved catalogues come before the slower
 * cloud markers, and each kind is read one day at a time.
 * @param {{readClips: (day: string, signal: AbortSignal) => Promise<readonly Clip[] | undefined>,
 *   readPeople: (day: string, clips: readonly Clip[], signal: AbortSignal) => Promise<readonly number[]>,
 *   mayReadPeople: () => boolean, show: (days: KnownDay[]) => void, now?: () => number}} options */
export function neighbourDays({ readClips, readPeople, mayReadPeople, show, now = Date.now }) {
  /** @type {Map<string, Entry>} */
  const days = new Map();
  /** @type {readonly string[]} */ let wanted = [];
  let lifetime = new AbortController();
  let readingClips = false,
    readingPeople = false;

  /** @param {string} day */
  function entryOf(day) {
    const entry = days.get(day) ?? { clipsDue: 0, peopleDue: 0 };
    days.set(day, entry);
    return entry;
  }
  function publish() {
    show([...days].flatMap(([day, { clips, people = [] }]) => (clips ? [{ day, clips, people }] : [])));
  }

  async function catalogues() {
    if (readingClips) return;
    readingClips = true;
    const { signal } = lifetime;
    try {
      for (;;) {
        const day = wanted.find(value => (days.get(value)?.clipsDue ?? 0) <= now());
        if (!day || signal.aborted) return;
        const clips = await readClips(day, signal).catch(() => undefined);
        if (signal.aborted) return;
        const entry = entryOf(day);
        entry.clipsDue = now() + (clips ? 120000 : 15000);
        if (clips) entry.clips = clips;
        publish();
        void markers();
      }
    } finally {
      if (signal === lifetime.signal) readingClips = false;
    }
  }

  async function markers() {
    if (readingPeople) return;
    readingPeople = true;
    const { signal } = lifetime;
    try {
      for (;;) {
        const day = mayReadPeople()
          ? wanted.find(value => {
              const entry = days.get(value);
              return entry?.clips?.length && entry.peopleDue <= now();
            })
          : undefined;
        if (!day || signal.aborted) return;
        const entry = entryOf(day);
        const people = await oneAtATime(async () =>
          signal.aborted ? undefined : readPeople(day, entry.clips ?? [], signal),
        ).catch(() => undefined);
        if (signal.aborted) return;
        entry.peopleDue = now() + (people ? 120000 : 45000);
        if (people) entry.people = people;
        publish();
      }
    } finally {
      if (signal === lifetime.signal) readingPeople = false;
    }
  }

  function resume() {
    if (!wanted.length) return;
    void catalogues();
    void markers();
  }
  return {
    resume,
    /** @param {readonly string[]} list */
    want(list) {
      wanted = list;
      resume();
    },
    /** Keep a day that was just selected, so leaving it does not blank it.
     * @param {string} day @param {readonly Clip[]} clips @param {readonly number[] | undefined} people */
    keep(day, clips, people) {
      const entry = entryOf(day);
      entry.clips = clips;
      if (people) entry.people = people;
      publish();
    },
    clear() {
      lifetime.abort();
      lifetime = new AbortController();
      readingClips = readingPeople = false;
      wanted = [];
      days.clear();
      show([]);
    },
  };
}
