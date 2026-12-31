import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingHttpHeaders } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { HttpRuntimeWorks } from "../src/infrastructure/runtime/http-runtime-works.ts";

const work = { id: "one", scope: { platformId: "acme & co", tenantId: "clínica/1", agentId: "recepção" } };

it("names whose work it is, encoded, and says when the Runtime knows no such work", async () =>
{
  const asked: IncomingHttpHeaders[] = [];
  let answer = { status: 200, body: JSON.stringify({ token: "secret" }) };
  const server = createServer((request, response) =>
  {
    asked.push(request.headers);
    request.resume();
    response.writeHead(answer.status).end(answer.body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const folder = await mkdtemp(path.join(tmpdir(), "coding-runtime-"));
  onTestFinished(async () =>
  {
    server.closeAllConnections();
    server.close();
    await rm(folder, { recursive: true });
  });
  await writeFile(path.join(folder, "key"), "service-key\n");
  const address = server.address();
  const port = typeof address === "object" ? String(address?.port) : "";
  const runtime = new HttpRuntimeWorks({
    url: `http://127.0.0.1:${port}`,
    keyFile: path.join(folder, "key"),
  });

  expect(await runtime.token(work, 600)).toBe("secret");
  answer = { status: 204, body: "" };
  expect(await runtime.giveResult(work, "DONE", { text: "Pronto", files: [] })).toBe(true);
  for (const headers of asked)
  {
    expect(headers).toMatchObject({
      authorization: "Bearer service-key",
      "x-jarvix-platform": "acme%20%26%20co",
      "x-jarvix-tenant": "cl%C3%ADnica%2F1",
      "x-jarvix-agent": "recep%C3%A7%C3%A3o",
    });
  }

  answer = { status: 404, body: JSON.stringify({ code: "unknown_work" }) };
  await expect(runtime.token(work, 600)).rejects.toThrow("404");
  expect(await runtime.giveResult(work, "DONE", { text: "Pronto", files: [] })).toBe(false);
});
