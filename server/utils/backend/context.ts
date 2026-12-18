import {ensureStorageRoot, getBackendConfig} from "./config";
import {createJobRepository, openDatabase} from "./database";
import {createWatchLibrary} from "./watch-library";

export const createBackendContext = async () => {
    const config = getBackendConfig();
    await ensureStorageRoot(config.storageRoot);
    const database = openDatabase(config.storageRoot);
    const jobs = createJobRepository(database);
    const watch = createWatchLibrary(database, config);

    return {
        config,
        database,
        jobs,
        watch
    };
};
