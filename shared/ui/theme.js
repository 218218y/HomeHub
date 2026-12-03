const button = document.querySelector('.theme-toggle');
const presentation = window.homeHubPresentation;

function render() {
  const light = presentation.resolvedTheme === 'light';
  const label = light ? 'מעבר למצב כהה' : 'מעבר למצב בהיר';
  button.setAttribute('aria-label', label);
  button.title = label;
  button.querySelector('use').setAttribute('href', '/assets/icons.svg#' + (light ? 'moon' : 'sun'));
}

if (button && presentation) {
  button.addEventListener('click', () => presentation.set(presentation.resolvedTheme === 'light' ? 'dark' : 'light'));
  presentation.subscribe(render);
  render();
}
