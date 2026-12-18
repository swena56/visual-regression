// Deterministic demo catalogue. Order is randomized with Math.random, which the harness seeds
// per project, so the same seed always renders the same order.
const PRODUCTS = [
  { id: 'p1', name: 'Aurora Lamp', price: 49, sale: false, img: 'aurora' },
  { id: 'p2', name: 'Meadow Mug', price: 14, sale: true, img: 'meadow' },
  { id: 'p3', name: 'Nebula Notebook', price: 22, sale: false, img: 'nebula' },
  { id: 'p4', name: 'Ember Candle', price: 18, sale: false, img: 'ember' },
  { id: 'p5', name: 'Harbor Tote', price: 35, sale: true, img: 'harbor' },
  { id: 'p6', name: 'Blossom Vase', price: 61, sale: false, img: 'blossom' },
];

function shuffle(items) {
  const out = items.slice();
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

function renderCard(p) {
  const card = document.createElement('article');
  card.className = 'card';
  card.setAttribute('data-testid', 'product-card');
  card.innerHTML = `
    <img loading="lazy" src="/img/${p.img}.svg" alt="${p.name}">
    <h3>${p.name}</h3>
    <div><span class="price${p.sale ? ' sale' : ''}" data-testid="price">$${p.price}.00</span>${p.sale ? '<span class="badge">Sale</span>' : ''}</div>`;
  return card;
}

// Simulated async API: the catalogue appears after a short delay, like a real fetch would.
setTimeout(() => {
  const grid = document.getElementById('grid');
  for (const p of shuffle(PRODUCTS)) grid.appendChild(renderCard(p));
  document.getElementById('loading').remove();
  document.body.dataset.ready = 'true';
}, 300);

function tick() {
  document.querySelectorAll('.timestamp').forEach((el) => {
    el.textContent = new Date().toISOString().slice(11, 19);
  });
}
tick();
setInterval(tick, 1000);
