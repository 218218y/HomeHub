// @ts-check
// The button of the plain pages. An application draws its own in React.
(() => {
  /** @type {HTMLElement | null} */
  const button = document.querySelector('.theme-toggle');
  const presentation = window.homeHubPresentation;
  if (!button || !presentation) return;

  const render = () => {
    const light = presentation.resolvedTheme === 'light';
    const label = light ? 'מעבר למצב כהה' : 'מעבר למצב בהיר';
    button.setAttribute('aria-label', label);
    button.title = label;
  };
  button.addEventListener('click', () => presentation.set(presentation.resolvedTheme === 'light' ? 'dark' : 'light'));
  presentation.subscribe(render);
  render();
})();
