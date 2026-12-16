'use strict';

/* ---------- date fields: the app's own calendar ---------- */
// A native <input type="date"> opened nothing on click in some browsers, so every
// field marked data-date-picker is shown as a button that always opens this
// calendar. The input stays in the DOM holding the value the rest of the tab
// already reads, and its value setter keeps the button's label in step.

(function () {
  const pad2 = (v) => String(v).padStart(2, '0');
  function todayKey() {
    const d = new Date();
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  }
  const keyOfDate = (d) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  function dateOfKey(key) {
    const [y, m, d] = String(key || '').split('-').map(Number);
    return new Date(y || 1970, (m || 1) - 1, d || 1, 12);
  }
  const DATE_STYLE = { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' };
  const WEEKDAYS = ['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su'];
  // Stepping back a month at a time makes an old date 40 taps away, so the
  // month title opens a year grid instead: any year from 2000 to next year.
  const MIN_YEAR = 2000;
  const maxYear = () => new Date().getFullYear() + 1;
  const yearPageStart = (year) => Math.max(MIN_YEAR, Math.floor((year - MIN_YEAR) / 12) * 12 + MIN_YEAR);

  const valueDescriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
  const pickers = [];
  let openPick = null;

  function renderYears(pick) {
    const cursor = pick.cursor || dateOfKey(pick.input.value || todayKey());
    pick.view = 'years';
    pick.grid.hidden = true;
    pick.weekdays.hidden = true;
    pick.years.hidden = false;
    pick.monthBtn.setAttribute('aria-expanded', 'true');
    const start = pick.yearPage;
    const end = Math.min(start + 11, maxYear());
    pick.month.textContent = `${start} – ${end}`;
    let markup = '';
    for (let year = start; year <= end; year += 1) {
      markup += `<button class="cal-year${year === cursor.getFullYear() ? ' is-selected' : ''}" type="button" data-year="${year}">${year}</button>`;
    }
    pick.years.innerHTML = markup;
  }

  function render(pick) {
    if (pick.view === 'years') return renderYears(pick);
    pick.grid.hidden = false;
    pick.weekdays.hidden = false;
    pick.years.hidden = true;
    pick.monthBtn.setAttribute('aria-expanded', 'false');
    const cursor = pick.cursor || dateOfKey(pick.input.value || todayKey());
    const start = new Date(cursor.getFullYear(), cursor.getMonth(), 1, 12);
    pick.month.textContent = start.toLocaleDateString('en-GB', { month: 'long', year: 'numeric' });
    const lead = (start.getDay() + 6) % 7;
    const days = new Date(start.getFullYear(), start.getMonth() + 1, 0).getDate();
    const selected = pick.input.value;
    const today = todayKey();
    let markup = '';
    for (let i = 0; i < lead; i += 1) markup += '<span class="cal-blank"></span>';
    for (let day = 1; day <= days; day += 1) {
      const key = keyOfDate(new Date(start.getFullYear(), start.getMonth(), day, 12));
      const classes = ['cal-day'];
      if (key === selected) classes.push('is-selected');
      if (key === today) classes.push('is-today');
      markup += `<button class="${classes.join(' ')}" type="button" data-date="${key}" aria-label="${key}"${
        key === selected ? ' aria-current="date"' : ''
      }>${day}</button>`;
    }
    pick.grid.innerHTML = markup;
  }

  function sync(pick) {
    const key = pick.input.value;
    pick.label.textContent = key ? dateOfKey(key).toLocaleDateString('en-GB', DATE_STYLE) : pick.emptyLabel;
    pick.root.classList.toggle('is-empty', !key);
  }

  function close(pick) {
    pick.cal.hidden = true;
    pick.button.setAttribute('aria-expanded', 'false');
    if (openPick === pick) openPick = null;
  }

  function closeAll(except) {
    pickers.forEach((pick) => {
      if (pick === except) return;
      close(pick);
    });
  }

  // The field can be much narrower than the calendar (a phone that wraps the
  // row leaves it 150px wide), so a fixed left/right anchor would push the
  // calendar off the screen. Measure the open calendar and keep it inside the
  // viewport instead, still hanging from its own field.
  function place(pick) {
    const cal = pick.cal;
    const root = pick.root.getBoundingClientRect();
    const width = cal.offsetWidth || 292;
    const margin = 8;
    let left = root.left;
    const maxLeft = window.innerWidth - margin - width;
    if (left > maxLeft) left = maxLeft;
    if (left < margin) left = margin;
    cal.style.right = 'auto';
    cal.style.left = `${Math.round(left - root.left)}px`;
    // A field low on a phone screen would open the calendar below the fold,
    // where it looks like nothing happened. Flip it above the field instead.
    const height = cal.offsetHeight || 320;
    if (root.bottom + 6 + height > window.innerHeight - margin) {
      cal.style.top = 'auto';
      cal.style.bottom = 'calc(100% + 6px)';
    } else {
      cal.style.top = '';
      cal.style.bottom = '';
    }
  }

  function open(pick) {
    closeAll(pick);
    pick.cursor = dateOfKey(pick.input.value || todayKey());
    pick.view = 'days';
    render(pick);
    pick.cal.hidden = false;
    place(pick);
    pick.button.setAttribute('aria-expanded', 'true');
    openPick = pick;
  }

  function choose(pick, key) {
    const before = pick.input.value;
    valueDescriptor.set.call(pick.input, key || '');
    sync(pick);
    close(pick);
    if (before === pick.input.value) return;
    pick.input.dispatchEvent(new Event('input', { bubbles: true }));
    pick.input.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function shift(pick, amount) {
    if (pick.view === 'years') {
      const next = pick.yearPage + amount * 12;
      pick.yearPage = Math.min(yearPageStart(maxYear()), Math.max(MIN_YEAR, next));
      render(pick);
      return;
    }
    const cursor = pick.cursor || dateOfKey(pick.input.value || todayKey());
    pick.cursor = new Date(cursor.getFullYear(), cursor.getMonth() + amount, 1, 12);
    render(pick);
  }

  function build(input) {
    const pick = {
      input,
      emptyLabel: input.dataset.dateEmpty || 'Choose a date',
      cursor: null,
    };

    const root = document.createElement('div');
    root.className = 'date-pick';
    pick.root = root;
    input.insertAdjacentElement('beforebegin', root);

    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'date-pick-open';
    button.setAttribute('aria-haspopup', 'dialog');
    button.setAttribute('aria-expanded', 'false');
    button.innerHTML =
      '<span class="date-pick-label"></span>' +
      '<svg class="calendar-icon" viewBox="0 0 24 24" aria-hidden="true">' +
      '<rect x="3" y="5" width="18" height="16" rx="2.5" /><path d="M8 3v4M16 3v4M3 10h18" /></svg>';
    pick.button = button;
    pick.label = button.querySelector('.date-pick-label');
    root.appendChild(button);
    root.appendChild(input);

    const cal = document.createElement('div');
    cal.className = 'date-pick-cal';
    cal.setAttribute('role', 'dialog');
    cal.setAttribute('aria-label', 'Choose a date');
    cal.hidden = true;
    cal.innerHTML = `
      <div class="cal-head">
        <button class="cal-nav" type="button" data-nav="-1" aria-label="Previous month">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14.5 6.5 9 12l5.5 5.5" /></svg>
        </button>
        <button class="cal-month-pick" type="button" data-month-pick aria-expanded="false">
          <span class="cal-month" aria-live="polite"></span>
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6" /></svg>
        </button>
        <button class="cal-nav" type="button" data-nav="1" aria-label="Next month">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9.5 6.5 15 12l-5.5 5.5" /></svg>
        </button>
      </div>
      <div class="cal-weekdays" aria-hidden="true">${WEEKDAYS.map((d) => `<span>${d}</span>`).join('')}</div>
      <div class="cal-grid"></div>
      <div class="cal-years" hidden></div>
      <div class="cal-foot">
        <button class="cal-today" type="button" data-today>Jump to today</button>
        ${input.dataset.dateClear ? '<button class="cal-clear" type="button" data-clear>Clear</button>' : ''}
      </div>`;
    pick.cal = cal;
    pick.month = cal.querySelector('.cal-month');
    pick.monthBtn = cal.querySelector('[data-month-pick]');
    pick.grid = cal.querySelector('.cal-grid');
    pick.weekdays = cal.querySelector('.cal-weekdays');
    pick.years = cal.querySelector('.cal-years');
    pick.view = 'days';
    pick.yearPage = MIN_YEAR;
    root.appendChild(cal);

    cal.id = `date-pick-cal-${pickers.length}`;
    button.setAttribute('aria-controls', cal.id);
    input.hidden = true;

    button.addEventListener('click', () => {
      if (cal.hidden) open(pick);
      else close(pick);
    });
    cal.querySelectorAll('[data-nav]').forEach((nav) => {
      nav.addEventListener('click', () => shift(pick, Number(nav.dataset.nav)));
    });
    pick.monthBtn.addEventListener('click', () => {
      if (pick.view === 'years') {
        pick.view = 'days';
        render(pick);
        return;
      }
      const cursor = pick.cursor || dateOfKey(pick.input.value || todayKey());
      pick.yearPage = yearPageStart(cursor.getFullYear());
      renderYears(pick);
    });
    pick.years.addEventListener('click', (event) => {
      const year = event.target.closest('.cal-year');
      if (!year) return;
      const cursor = pick.cursor || dateOfKey(pick.input.value || todayKey());
      pick.cursor = new Date(Number(year.dataset.year), cursor.getMonth(), 1, 12);
      pick.view = 'days';
      render(pick);
    });
    cal.querySelector('[data-today]')?.addEventListener('click', () => choose(pick, todayKey()));
    cal.querySelector('[data-clear]')?.addEventListener('click', () => choose(pick, ''));
    pick.grid.addEventListener('click', (event) => {
      const day = event.target.closest('.cal-day');
      if (day) choose(pick, day.dataset.date);
    });

    // Programmatic writes (Today / Yesterday / Tomorrow, defaults) keep the
    // button label and the calendar's selected day in step.
    Object.defineProperty(input, 'value', {
      configurable: true,
      get() {
        return valueDescriptor.get.call(this);
      },
      set(next) {
        valueDescriptor.set.call(this, next == null ? '' : String(next));
        sync(pick);
        if (openPick === pick && !cal.hidden) render(pick);
      },
    });

    pickers.push(pick);
    sync(pick);
    return pick;
  }

  document.querySelectorAll('input[data-date-picker]').forEach(build);

  document.addEventListener('click', (event) => {
    if (!openPick) return;
    if (openPick.root.contains(event.target)) return;
    close(openPick);
  });

  window.addEventListener('resize', () => {
    if (openPick) place(openPick);
  });

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && openPick) {
      close(openPick);
      openPick.button.focus();
    }
  });

  // A tab switch hides the field the calendar hangs from; leaving it open would
  // put it back over another tab's content.
  document.querySelectorAll('.app-tab').forEach((tab) => {
    tab.addEventListener('click', () => closeAll(null));
  });
})();
