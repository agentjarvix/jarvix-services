import { readFile } from "node:fs/promises";
import type { ComputerToStart, IComputers } from "../../domain/repositories/work/i-computers.ts";

/** Where the computers run and what each one has. */
export interface KubernetesComputersSettings
{
  /** The address of the Kubernetes API. Its certificate is trusted through NODE_EXTRA_CA_CERTS. */
  readonly apiUrl: string;
  /** The access of this service, read at each call because Kubernetes changes it. */
  readonly accessFile: string;
  /** A namespace with nothing else in it, the only one where this service may create and delete a pod. */
  readonly namespace: string;
  readonly image: string;
  readonly imagePullSecret?: string;
  /** The isolation, such as gVisor's. A server without it refuses the pod. */
  readonly runtimeClass: string;
  /** The one address that a computer reaches. */
  readonly doorUrl: string;
  /** An address that the network rule closes to a computer, by which it knows that the rule holds. */
  readonly closedUrl: string;
  readonly cpu: string;
  /** The files are in memory, so this is for both. */
  readonly memoryMb: number;
  readonly filesMb: number;
}

const timeoutMs = 30_000;

function podName(workId: string): string
{
  return `coding-${workId}`;
}

/** The pod of one piece of work: no access to Kubernetes, no key, nothing to write to but its own memory. */
export function computerPod(settings: KubernetesComputersSettings, computer: ComputerToStart): object
{
  return {
    apiVersion: "v1",
    kind: "Pod",
    metadata: {
      name: podName(computer.workId),
      namespace: settings.namespace,
      labels: { "app.kubernetes.io/name": "jarvix-coding-computer", "app.kubernetes.io/part-of": "jarvix" },
    },
    spec: {
      runtimeClassName: settings.runtimeClass,
      restartPolicy: "Never",
      activeDeadlineSeconds: computer.longestSeconds,
      terminationGracePeriodSeconds: 0,
      automountServiceAccountToken: false,
      enableServiceLinks: false,
      ...(settings.imagePullSecret === undefined
        ? {}
        : { imagePullSecrets: [{ name: settings.imagePullSecret }] }),
      securityContext: {
        runAsNonRoot: true,
        runAsUser: 1000,
        runAsGroup: 1000,
        fsGroup: 1000,
        seccompProfile: { type: "RuntimeDefault" },
      },
      containers: [{
        name: "computer",
        image: settings.image,
        env: [
          { name: "CODING_DOOR_URL", value: settings.doorUrl },
          { name: "CODING_CLOSED_URL", value: settings.closedUrl },
          { name: "CODING_WORK_TOKEN", value: computer.token },
        ],
        resources: {
          requests: { cpu: "100m", memory: `${String(settings.memoryMb)}Mi` },
          limits: { cpu: settings.cpu, memory: `${String(settings.memoryMb)}Mi`, "ephemeral-storage": "1Gi" },
        },
        securityContext: {
          allowPrivilegeEscalation: false,
          readOnlyRootFilesystem: true,
          capabilities: { drop: ["ALL"] },
        },
        volumeMounts: [{ name: "work", mountPath: "/tmp" }],
      }],
      volumes: [{
        name: "work",
        emptyDir: { medium: "Memory", sizeLimit: `${String(settings.filesMb)}Mi` },
      }],
    },
  };
}

/** The computers as plain pods. It only creates and deletes them, which is all that its role allows. */
export class KubernetesComputers implements IComputers
{
  public constructor(private readonly settings: KubernetesComputersSettings)
  {}

  public async start(computer: ComputerToStart): Promise<void>
  {
    const status = await this.call("POST", "", computerPod(this.settings, computer));
    // 409: it is already there.
    if (status !== 409 && (status < 200 || status > 299))
    {
      throw new Error(`Kubernetes answered ${String(status)} to the start of a computer`);
    }
  }

  public async remove(workId: string): Promise<boolean>
  {
    const status = await this.call("DELETE", `/${podName(workId)}`, {
      apiVersion: "v1",
      kind: "DeleteOptions",
      gracePeriodSeconds: 0,
    });
    if (status === 404) return true;
    // 409: it is already being deleted.
    if (status === 409 || (status >= 200 && status <= 299)) return false;
    throw new Error(`Kubernetes answered ${String(status)} to the end of a computer`);
  }

  /** The status alone: an answer may repeat the pod, with its token, so it is neither read nor logged. */
  private async call(method: string, path: string, body: object): Promise<number>
  {
    const access = (await readFile(this.settings.accessFile, "utf8")).trim();
    const response = await fetch(
      `${this.settings.apiUrl}/api/v1/namespaces/${this.settings.namespace}/pods${path}`,
      {
        method,
        headers: { authorization: `Bearer ${access}`, "content-type": "application/json" },
        body: JSON.stringify(body),
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      },
    );
    await response.body?.cancel();
    return response.status;
  }
}
