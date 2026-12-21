// matter.js fixes its Node.js defaults the first time `@matter/main` or `@matter/nodejs` is
// imported, so every module that imports them starts with `import "./matter-config.js"`.
// A service owns its process: no argv/env/config file, no signal or exit hooks (index.ts has SIGTERM).
import { config } from "@matter/nodejs/config";

config.trapProcessSignals = false;
config.trapUnhandledErrors = false;
config.setProcessExitCodeOnError = false;
config.loadProcessArgv = false;
config.loadProcessEnv = false;
config.loadConfigFile = false;
