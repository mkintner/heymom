// Only the current UTC offset travels to the other caller. The device's time
// zone, manual choice and formatted time are never sent to the server or saved.
const minute = 60_000;

function offsetAt(formatter, now) {
  if (!formatter) return -new Date(now).getTimezoneOffset();
  // Interpret the wall clock as UTC to get the offset, including changes of
  // day, half-hour zones and daylight saving transitions during a call.
  const parts = Object.fromEntries(formatter.formatToParts(now).map(p => [p.type, Number(p.value)]));
  const wallTime = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute);
  return wallTime / minute - Math.floor(now / minute);
}

export function attachClocks({ local, remote, select, signal }) {
  const time = new Intl.DateTimeFormat(undefined, { timeZone: 'UTC', hour: 'numeric', minute: '2-digit' });
  let timer, formatter, send, sent;
  let theirs = null;

  select.add(new Option('Auto time zone', 'auto'));
  select.add(new Option('Hide my time', 'hide'));
  select.add(new Option('UTC', 'UTC'));
  const zones = Intl.supportedValuesOf?.('timeZone') ?? [
    'America/New_York', 'America/Chicago', 'America/Denver', 'America/Los_Angeles',
    'America/Anchorage', 'Pacific/Honolulu', 'Europe/London', 'Europe/Paris',
    'Asia/Kolkata', 'Asia/Tokyo', 'Australia/Sydney',
  ];
  for (const zone of zones) select.add(new Option(zone.replaceAll('_', ' '), zone));
  select.title = 'Choose the time you share with the other caller, or hide it.';

  function display(element, label, offset, now) {
    element.hidden = offset === null;
    element.textContent = element.hidden ? '' : label + ' · ' + time.format(now + offset * minute);
  }

  function tick() {
    if (signal.aborted) return;
    const now = Date.now();
    const mine = select.value === 'hide' ? null : offsetAt(formatter, now);
    display(local, 'You', mine, now);
    display(remote, 'Them', theirs, now);
    if (send && mine !== sent && send(mine)) sent = mine;
    clearTimeout(timer);
    timer = setTimeout(tick, minute - (now % minute) + 30);
  }

  select.addEventListener('change', () => {
    formatter = ['auto', 'hide'].includes(select.value) ? undefined :
      new Intl.DateTimeFormat('en-US', {
        timeZone: select.value, hourCycle: 'h23', year: 'numeric', month: 'numeric',
        day: 'numeric', hour: 'numeric', minute: 'numeric',
      });
    tick();
  }, { signal });
  document.addEventListener('visibilitychange', tick, { signal });
  signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
  tick();

  return {
    connect(write) {
      send = write;
      sent = undefined;
      tick();
    },
    receive(value) {
      if (value === 'hide') theirs = null;
      else if (/^-?\d{1,3}$/.test(value) && +value >= -720 && +value <= 840) theirs = +value;
      else return;
      display(remote, 'Them', theirs, Date.now());
    },
    disconnect() {
      send = undefined;
      theirs = null;
      display(remote, 'Them', null, Date.now());
    },
  };
}
