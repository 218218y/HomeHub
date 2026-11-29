export function Icon({ name }: { name: string }) {
  return <svg aria-hidden="true"><use href={'/assets/icons.svg#' + name} /></svg>;
}
