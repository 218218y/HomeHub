// The clock of the service behind this page. A page opened from another computer shows one
// clock and is served by another, and two computers in a home are often seconds apart. A
// service judges the age of a command by its own clock, so a time that is sent to it, or
// compared with a time it reported, has to be a time of that clock.
let ahead = 0;

/** Learns the service's time from an answer. The header holds whole seconds, so it gives a range and not a moment. */
function hear(response: Response, sent: number, heard: number) {
  const second = Date.parse(response.headers.get('date') ?? '');
  if (Number.isNaN(second)) return;
  const least = second - heard;
  const most = second + 1000 - sent;
  // Everything in the range agrees with the answer. Keeping what is known avoids a clock that moves with every reply.
  if (ahead < least || ahead > most) ahead = (least + most) / 2;
}

/** `fetch` of the service of this page. Every answer, a refusal too, keeps the service's clock known. */
export async function serviceFetch(input: RequestInfo | URL, init?: RequestInit) {
  const sent = Date.now();
  const response = await fetch(input, init);
  hear(response, sent, Date.now());
  return response;
}

/** The time now by the service's clock; by this computer's own until the service first answers. */
export const serviceNow = () => Math.round(Date.now() + ahead);
