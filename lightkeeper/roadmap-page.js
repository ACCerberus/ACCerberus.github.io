/* Roadmap page: the bugs being fixed and the to-do list come from the newest entry of changelog.json, the same
   lists as the Version page, so both stay in step with each release. */
(async () => {
  const fill = (id, items, empty) => {
    const ul = document.getElementById(id);
    if (!ul) return;
    ul.replaceChildren(...(items && items.length ? items : [empty]).map((t) => {
      const li = document.createElement('li'); li.textContent = t; return li;
    }));
  };
  try {
    const log = await fetch('./changelog.json', { cache: 'no-store' }).then((r) => r.json());
    const latest = log[0] || {};
    fill('rm-issues', latest.known_issues, 'No known bugs right now.');
    fill('rm-todo', latest.todo, 'Nothing on the list right now.');
    const v = document.getElementById('rm-version');
    if (v && latest.version) v.textContent = `As of version ${latest.version}`;
  } catch {
    fill('rm-issues', [], 'Could not load the list right now. It is also on the Version page.');
    fill('rm-todo', [], 'Could not load the list right now. It is also on the Version page.');
  }
})();
