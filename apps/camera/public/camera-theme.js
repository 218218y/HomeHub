const key = 'camera-hub.theme';
const button = document.querySelector('.theme-toggle');
let light = false;
try { light = localStorage.getItem(key) === 'light'; } catch { /* Storage can be blocked. */ }

function render() {
  document.documentElement.dataset.theme = light ? 'light' : 'dark';
  document.querySelector('meta[name="theme-color"]').content = light ? '#f5f3ee' : '#111417';
  const label = light ? 'מעבר למצב כהה' : 'מעבר למצב בהיר';
  button.setAttribute('aria-label', label);
  button.title = label;
  button.querySelector('use').setAttribute('href', '/assets/icons.svg#' + (light ? 'moon' : 'sun'));
}

button.addEventListener('click', () => {
  light = !light;
  try { localStorage.setItem(key, light ? 'light' : 'dark'); } catch { /* Keep the current page theme. */ }
  render();
});
render();
