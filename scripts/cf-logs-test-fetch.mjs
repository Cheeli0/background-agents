// Preloaded by cf-logs.test.ts: serves the JSON in CF_LOGS_TEST_RESPONSE as the only fetch response.
const response = JSON.parse(process.env.CF_LOGS_TEST_RESPONSE ?? "null");
globalThis.fetch = async () => Response.json(response);
