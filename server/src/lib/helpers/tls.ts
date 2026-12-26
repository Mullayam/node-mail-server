import { readFileSync } from "fs";
import { env } from "../../config/env";
import { Logging } from "../logs";

export function loadTlsFiles(): { key?: Buffer; cert?: Buffer } {
	const { privateKeyPath, certificatePath } = env.tls;
	try {
		if (privateKeyPath && certificatePath) {
			return {
				key: readFileSync(privateKeyPath),
				cert: readFileSync(certificatePath),
			};
		}
		Logging.dev(
			"TLS paths are not set, STARTTLS uses a test certificate that mail clients will not trust",
			"notice",
		);
	} catch (error) {
		Logging.dev(
			`Cannot read the TLS files, STARTTLS uses a test certificate that mail clients will not trust: ${error}`,
			"error",
		);
	}
	return {};
}
