/** Files the agent carries inside itself, imported `with { type: 'text' }`. */
declare module '*.ps1' {
  const text: string;
  export default text;
}
declare module '*.svg' {
  const text: string;
  export default text;
}
