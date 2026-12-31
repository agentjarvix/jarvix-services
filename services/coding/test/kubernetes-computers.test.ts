import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { computerPod, KubernetesComputers } from "../src/infrastructure/kubernetes/kubernetes-computers.ts";

const settings = {
  apiUrl: "",
  accessFile: "",
  namespace: "jarvix-coding",
  image: "computer:1",
  runtimeClass: "gvisor",
  doorUrl: "http://coding:3001",
  closedUrl: "http://coding:3000",
  cpu: "1",
  memoryMb: 2048,
  filesMb: 1024,
};
const computer = { workId: "0191", token: "secret", longestSeconds: 4200 };

it("makes a pod that is isolated, has no access to Kubernetes and ends by itself", () =>
{
  expect(computerPod(settings, computer)).toMatchObject({
    metadata: { name: "coding-0191", namespace: "jarvix-coding" },
    spec: {
      runtimeClassName: "gvisor",
      restartPolicy: "Never",
      activeDeadlineSeconds: 4200,
      automountServiceAccountToken: false,
      enableServiceLinks: false,
      securityContext: { runAsNonRoot: true },
      containers: [{
        securityContext: {
          allowPrivilegeEscalation: false,
          readOnlyRootFilesystem: true,
          capabilities: { drop: ["ALL"] },
        },
        volumeMounts: [{ mountPath: "/tmp" }],
      }],
      volumes: [{ emptyDir: { medium: "Memory" } }],
    },
  });
});

it("starts a computer once, and says that it is gone only when Kubernetes has none", async () =>
{
  const folder = await mkdtemp(path.join(tmpdir(), "coding-access-"));
  const statuses = [201, 409, 500, 200, 409, 404, 403];
  const calls: string[] = [];
  const server = createServer((request, response) =>
  {
    calls.push(`${request.method ?? ""} ${request.url ?? ""} ${request.headers.authorization ?? ""}`);
    request.resume();
    response.writeHead(statuses.shift() ?? 500).end("{}");
  });
  try
  {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("There is no port");
    const accessFile = path.join(folder, "token");
    await writeFile(accessFile, "access\n");
    const computers = new KubernetesComputers({
      ...settings,
      accessFile,
      apiUrl: `http://127.0.0.1:${String(address.port)}`,
    });
    await computers.start(computer);
    await computers.start(computer);
    await expect(computers.start(computer)).rejects.toThrow("500");
    expect([await computers.remove("0191"), await computers.remove("0191"), await computers.remove("0191")])
      .toEqual([false, false, true]);
    await expect(computers.remove("0191")).rejects.toThrow("403");
    expect([...new Set(calls)]).toEqual([
      "POST /api/v1/namespaces/jarvix-coding/pods Bearer access",
      "DELETE /api/v1/namespaces/jarvix-coding/pods/coding-0191 Bearer access",
    ]);
  }
  finally
  {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(folder, { recursive: true });
  }
});
