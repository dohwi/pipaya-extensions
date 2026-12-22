// Bun can run multiple files in one process. Never leave an old fixture's server paths or credentials behind.
export function isolateServerEnv() {
	const keys = ["PIPAYA_DB", "PIPAYA_DATA_DIR", "PIPAYA_TOKEN", "PIPAYA_HOST", "PIPAYA_PORT"];
	const saved = keys.map((key) => [key, process.env[key]] as const);
	for (const key of keys) delete process.env[key];
	return () => {
		for (const [key, value] of saved) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	};
}
