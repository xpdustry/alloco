export const ROOT = "/sys/fs/cgroup";

/** The cgroups an OCI spec asks for, below the host's cgroup root. */
export const containerCgroup = (id: string) => `/alloco/${id}`;
export const nodeCgroup = (id: string) => `/alloco-node/${id}`;

export const containerPath = (id: string) => `${ROOT}${containerCgroup(id)}`;
export const nodePath = (id: string) => `${ROOT}${nodeCgroup(id)}`;
