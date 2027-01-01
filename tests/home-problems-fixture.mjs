const minute = 60_000;
const day = 24 * 60 * minute;

/** What a computer may tell of: a schedule, something that is not in order now, and a fault of the software. */
export function exampleProblems(now = Date.now()) {
  const base = { steps: [], count: 1, first: now - day, last: now - day, open: true, seen: false };
  return {
    apiVersion: 1,
    now,
    mark: 7,
    problems: [
      {
        ...base,
        ...{ key: 'clock', kind: 'condition', app: 'platform', title: '', code: 'clockBehind', amount: 4.8, mark: 7 },
        last: now,
      },
      {
        ...base,
        ...{ key: 'rule 1', kind: 'schedule', app: 'aircare', title: 'נעילת ילדים לפני שבת', code: 'partly', mark: 6 },
        ...{ count: 2, first: now - 8 * day },
        steps: [
          { app: 'aircare', name: 'מטהר חדר ילדים', code: 'unreachable' },
          { app: 'dreame', name: 'L20 Ultra', code: 'rejected' },
        ],
      },
      {
        ...base,
        ...{ key: 'rule 2', kind: 'schedule', app: 'climate', title: 'קירור בבוקר', code: 'missed', mark: 2 },
        ...{ open: false, seen: true, first: now - 3 * day, last: now - 3 * day },
      },
      {
        ...base,
        ...{ key: 'cloud', kind: 'condition', app: 'platform', title: '', code: 'cloudOffline', mark: 3 },
        ...{ open: false, first: now - 2 * day, last: now - 2 * day + 40 * minute },
      },
      {
        ...base,
        ...{ key: 'fault 1', kind: 'fault', app: 'climate', title: 'log.local_home.supervision', code: 'TimeoutError' },
        ...{ open: false, seen: true, count: 41, mark: 0 },
      },
    ],
  };
}

/** Answers the page as the Hub does, and keeps what the page marked as read. */
export async function answerProblems(page, list = exampleProblems()) {
  const state = { list, marks: [], refuse: false };
  await page.route('**/api/v1/system/problems**', route => {
    const mark = /\/seen\/(\d+)$/.exec(new URL(route.request().url()).pathname)?.[1];
    if (!mark) return route.fulfill({ json: state.list });
    if (state.refuse || route.request().headers()['x-homehub-client'] !== 'management')
      return route.fulfill({ status: 503, json: { error: 'unavailable' } });
    state.marks.push(Number(mark));
    const problems = state.list.problems.map(problem => ({ ...problem, seen: problem.seen || problem.mark <= mark }));
    state.list = { ...state.list, now: Date.now(), problems };
    return route.fulfill({ json: state.list });
  });
  return state;
}
