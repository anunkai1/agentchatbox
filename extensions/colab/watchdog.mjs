// Detached Colab idle-lease watchdog launcher runnable from any cwd.
import { tsImport } from "tsx/esm/api";

await tsImport("./watchdog-cli.ts", import.meta.url);
