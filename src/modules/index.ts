// Every backup module, in run order. `larkive backup --only <ids>` selects
// from this table; verify reports on the same modules.
import type { BackupModule } from "../backup/module.ts";
import { chatsModule } from "./chats.ts";
import { docsModule } from "./docs.ts";
import { extrasModule } from "./extras.ts";
import { minutesModule } from "./minutes.ts";
import { peopleModule } from "./people.ts";
import { recordingsModule } from "./recordings.ts";

// people reads the messages chats wrote; recordings reads the index minutes wrote.
export const MODULES: readonly BackupModule[] = [chatsModule, peopleModule, minutesModule, recordingsModule, docsModule, extrasModule];
