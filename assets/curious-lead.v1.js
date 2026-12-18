// "Curious about DPC?" homepage form. The section stays hidden until
// /api/curious-lead says the form is switched on.
(() => {
  const section = document.querySelector('[data-curious-section]');
  const form = section?.querySelector('[data-curious-form]');
  if (!section || !form) return;
  const error = form.querySelector('[data-curious-error]');
  const thanks = section.querySelector('[data-curious-thanks]');
  const button = form.querySelector('button[type="submit"]');
  // One id per entry, kept across retries so a retry never creates a second entry.
  let requestId = null;

  const newId = () => (crypto.randomUUID ? crypto.randomUUID()
    : '10000000-1000-4000-8000-100000000000'.replace(/[018]/g, c => (c ^ crypto.getRandomValues(new Uint8Array(1))[0] & 15 >> c / 4).toString(16)));

  fetch('/api/curious-lead', { headers: { Accept: 'application/json' }, cache: 'no-store' })
    .then(response => (response.ok ? response.json() : null))
    .then(state => { if (state && state.enabled === true) section.hidden = false; })
    .catch(() => {});

  function showError(message, field) {
    error.textContent = message;
    error.hidden = false;
    if (field) field.focus();
  }

  function readForm() {
    const data = new FormData(form);
    return {
      firstName: String(data.get('firstName') || '').trim(),
      lastName: String(data.get('lastName') || '').trim(),
      email: String(data.get('email') || '').trim(),
      phone: String(data.get('phone') || '').trim(),
      usuallyOrders: String(data.get('usuallyOrders') || ''),
      bestDays: data.getAll('bestDays').map(String),
      heardAbout: String(data.get('heardAbout') || '').trim(),
      ageConfirmed: form.elements.ageConfirmed.checked,
      website: String(data.get('website') || ''),
    };
  }

  function check(entry) {
    const el = form.elements;
    if (!entry.firstName || !entry.lastName) return ['Please add your first and last name.', entry.firstName ? el.lastName : el.firstName];
    if (!el.email.checkValidity() || !entry.email) return ['That email doesn’t look right. Please check it and try again.', el.email];
    if (!entry.usuallyOrders) return ['Please choose what you usually order.', form.querySelector('input[name="usuallyOrders"]')];
    if (!entry.bestDays.length) return ['Please choose at least one day that works for you.', form.querySelector('input[name="bestDays"]')];
    if (!entry.heardAbout) return ['Please tell us how you heard about us.', el.heardAbout];
    if (!entry.ageConfirmed) return ['Please confirm you are 21 or older.', el.ageConfirmed];
    return null;
  }

  form.addEventListener('input', () => { error.hidden = true; });
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (button.disabled) return;
    const entry = readForm();
    const problem = check(entry);
    if (problem) return showError(...problem);
    error.hidden = true;
    requestId = requestId || newId();
    button.disabled = true;
    button.textContent = 'Sending…';
    try {
      const response = await fetch('/api/curious-lead', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ requestId, ...entry }),
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok || result.success !== true) {
        showError(result.message || 'Something stuck on our end. Please try again, or email hello@downtownpourcollective.com.');
        return;
      }
      thanks.textContent = `Thanks, ${entry.firstName}. Nick will be in touch by email soon to set a time.`;
      form.hidden = true;
      thanks.hidden = false;
      thanks.focus();
    } catch {
      showError('We couldn’t reach DPC just now. Please check your connection and try again.');
    } finally {
      button.disabled = false;
      button.textContent = 'Meet Nick';
    }
  });
})();
