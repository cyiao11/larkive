// The plugin registry: one list. Order is the nav order; the first plugin
// with a nav entry is the home page.
import type { Plugin } from "./plugin.ts";
import { chatsPlugin } from "./plugins/chats/plugin.ts";
import { coveragePlugin } from "./plugins/coverage.ts";
import { docsPlugin } from "./plugins/docs.ts";
import { minutesPlugin } from "./plugins/minutes.ts";

export const PLUGINS: readonly Plugin[] = [chatsPlugin, minutesPlugin, docsPlugin, coveragePlugin];
