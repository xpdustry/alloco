import * as Schema from "effect/Schema";

export class NetworkCommandFailed extends Schema.TaggedError<NetworkCommandFailed>()(
  "NetworkCommandFailed",
  { command: Schema.String, exitCode: Schema.NullOr(Schema.Int), detail: Schema.String },
) {
  override get message() {
    return this.exitCode === null
      ? `${this.command} did not finish: ${this.detail}`
      : `${this.command} exited ${this.exitCode}: ${this.detail}`;
  }
}

export class InvalidNetwork extends Schema.TaggedError<InvalidNetwork>()("InvalidNetwork", {
  field: Schema.String,
  detail: Schema.String,
}) {
  override get message() {
    return `The network's ${this.field} is not valid. ${this.detail}`;
  }
}

export class SubnetTaken extends Schema.TaggedError<SubnetTaken>()("SubnetTaken", {
  subnet: Schema.String,
  network: Schema.String,
}) {
  override get message() {
    return `The subnet ${this.subnet} overlaps network ${this.network}. Choose another subnet.`;
  }
}

export class SubnetExhausted extends Schema.TaggedError<SubnetExhausted>()("SubnetExhausted", {
  subnet: Schema.String,
}) {
  override get message() {
    return `The subnet ${this.subnet} has no free address. Remove a container first.`;
  }
}

export class AddressRefused extends Schema.TaggedError<AddressRefused>()("AddressRefused", {
  address: Schema.String,
  reason: Schema.Literals(["taken", "outside-subnet", "reserved"]),
}) {
  override get message() {
    const why = {
      taken: "Another container uses it.",
      "outside-subnet": "It is outside the network's subnet.",
      reserved: "It is the network, gateway or broadcast address.",
    } as const;
    return `The address ${this.address} cannot be assigned. ${why[this.reason]}`;
  }
}

export class PortTaken extends Schema.TaggedError<PortTaken>()("PortTaken", {
  protocol: Schema.Literals(["tcp", "udp"]),
  hostPort: Schema.Int,
  /** The container that publishes the port, or `null` when a process on the host listens on it. */
  container: Schema.NullOr(Schema.String),
}) {
  override get message() {
    const holder =
      this.container === null ? "a process on the host" : `container ${this.container}`;
    return `Host port ${this.hostPort}/${this.protocol} is used by ${holder}. Choose another port.`;
  }
}

export class NetworkNotFound extends Schema.TaggedError<NetworkNotFound>()("NetworkNotFound", {
  network: Schema.String,
}) {
  override get message() {
    return `The network ${this.network} does not exist. Create it first.`;
  }
}

export class NetworkInUse extends Schema.TaggedError<NetworkInUse>()("NetworkInUse", {
  network: Schema.String,
  containers: Schema.Array(Schema.String),
}) {
  override get message() {
    return `The network ${this.network} still has containers: ${this.containers.join(", ")}. Detach them first.`;
  }
}

export class NotAttached extends Schema.TaggedError<NotAttached>()("NotAttached", {
  container: Schema.String,
}) {
  override get message() {
    return `The container ${this.container} is not attached to a network.`;
  }
}

export class NamespaceRefused extends Schema.TaggedError<NamespaceRefused>()("NamespaceRefused", {
  path: Schema.String,
  reason: Schema.Literals(["missing", "host"]),
}) {
  override get message() {
    return this.reason === "host"
      ? `${this.path} is the host's network namespace. A container needs its own.`
      : `${this.path} does not exist. The process may have exited.`;
  }
}

export class NetworkStateFailed extends Schema.TaggedError<NetworkStateFailed>()(
  "NetworkStateFailed",
  { path: Schema.String, detail: Schema.String },
) {
  override get message() {
    return `Cannot read or write ${this.path}: ${this.detail}`;
  }
}

export class DnsListenFailed extends Schema.TaggedError<DnsListenFailed>()("DnsListenFailed", {
  address: Schema.String,
  detail: Schema.String,
}) {
  override get message() {
    return `The DNS server cannot listen on ${this.address} port 53: ${this.detail}`;
  }
}

export class LocalRuleAmbiguous extends Schema.TaggedError<LocalRuleAmbiguous>()(
  "LocalRuleAmbiguous",
  { priority: Schema.Int },
) {
  override get message() {
    return `Two \`ip rule\` entries look up the \`local\` table at priority ${this.priority}, and one has a selector. Removing the host's own could remove the other. Move the one with a selector to another priority.`;
  }
}

export class RollbackFailed extends Schema.TaggedError<RollbackFailed>()("RollbackFailed", {
  change: Schema.String,
  rollback: Schema.Array(Schema.String),
}) {
  override get message() {
    return `A network change failed, and the previous state was not fully restored. Change: ${this.change}. Rollback: ${this.rollback.join("; ")}.`;
  }
}

export type HostFailure =
  | NetworkCommandFailed
  | NetworkStateFailed
  | DnsListenFailed
  | NamespaceRefused
  | LocalRuleAmbiguous
  | RollbackFailed;
