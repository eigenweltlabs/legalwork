/// <reference path="./scripts/app-runtime-module.d.ts" />
export {};

declare module "react" {
  interface CSSProperties extends React.CSSProperties {
    [key: `--${string}`]: string | number | undefined;
  }
}
