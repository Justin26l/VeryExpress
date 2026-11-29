import utils from "~/utils";
import log from "~/utils/logger";

import vexDbConnectorTemplate from "./vexDbConnector.template";

/**
 * Emits `_services/VexDbConnector.gen.ts` — the static `_services` copy skips this file.
 *
 * The body depends on the project: a document that declares `x-documentConfig.schema` needs the
 * schema created before synchronize, and the emitted connector carries that step plus the schema
 * import. Without a declared schema the emitted body is the plain connector.
 */
export async function compile(options: {
    serviceDir: string;
    schemasDeclared: boolean;
}): Promise<void> {
    log.process("VexDbConnector");

    utils.common.writeFile(
        "VexDbConnector",
        `${options.serviceDir}/VexDbConnector.gen.ts`,
        vexDbConnectorTemplate({ schemasDeclared: options.schemasDeclared }),
    );
}

export default { compile };
