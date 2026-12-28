// The first import of a heavy worker entry: nothing may read or pass on the environment before this ran (senpi#9540).
import { dropWorkerCompileCacheEnv } from "../../compile-cache.ts";

dropWorkerCompileCacheEnv();
