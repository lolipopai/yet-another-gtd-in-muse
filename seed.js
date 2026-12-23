// Seeds GENERIC demo data so the app is explorable out of the box.
// Run once: `npm run seed`. Safe to re-run (no-op unless the database is empty).
// Delete gtd.db to start clean.
const store = require('./db');

const state = store.getState();
if (state.items.length || state.areas.length || state.projects.length) {
  console.log('Database already has data; skipping seed.');
  process.exit(0);
}

const personal = store.createArea('Personal');
const work = store.createArea('Work');
const home = store.createArea('Home');

const kitchen = store.createProject({ name: 'Kitchen remodel', note: 'Demo project' });
const spanish = store.createProject({ name: 'Learn Spanish', note: 'Demo project' });

function add(headline, opts = {}) {
  const item = store.createItem({ headline, ...opts });
  (opts.tags || []).forEach(t => store.addTag(item.id, t));
  return item;
}

// Shows the unified timeline: a date change carrying its reason, plus a
// pure note entry.
const dentist = add('Book dentist appointment', { area_id: personal.id, gtd_list: 'doing', date: '2026-12-18', tags: ['calls', 'health'] });
store.setDate(dentist.id, '2026-12-21', 'Clinic only had morning slots that week; moved to the following Monday.');
store.addNote(dentist.id, 'Ask about the chipped molar while booking.');

add('Renew library card', { area_id: personal.id, gtd_list: 'delayed', date: '2027-01-11', tags: ['errands'] });
add('Prepare quarterly report draft', { area_id: work.id, gtd_list: 'doing', tags: ['writing'] });
add('Waiting on vendor quote for laptops', { area_id: work.id, gtd_list: 'sent', tags: ['waiting-on'] });
add('Measure kitchen cabinets', { area_id: home.id, gtd_list: 'doing', project_id: kitchen.id, tags: ['errands'] });
add('Get three contractor bids', { area_id: home.id, gtd_list: 'sent', project_id: kitchen.id });
add('Practice Spanish 15 minutes', { area_id: personal.id, gtd_list: 'doing', project_id: spanish.id, tags: ['daily'] });
add('Fix leaky faucet', { area_id: home.id, gtd_list: 'inbox', tags: ['errands'] });
const done = add('File last month\'s receipts', { area_id: personal.id, gtd_list: 'doing' });
store.updateItem(done.id, { gtd_list: 'done', note: 'Filed with the December expenses.' });
// A finished project, so the Projects view's done section has something in it.
const garage = store.createProject({ name: 'Garage cleanout', note: 'Demo project' });
const shelves = add('Put up garage shelves', { area_id: home.id, gtd_list: 'doing', project_id: garage.id });
store.updateItem(shelves.id, { gtd_list: 'done' });
store.updateProject(garage.id, { status: 'done' });

console.log('Seeded demo data: 3 areas, 3 projects, 10 items.');
