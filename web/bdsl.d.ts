// Example programs are bundled as text (esbuild --loader:.bdsl=text).
declare module "*.bdsl" {
  const source: string;
  export default source;
}
