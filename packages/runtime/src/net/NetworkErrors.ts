import * as Schema from "effect/Schema";

export class InvalidNetwork extends Schema.TaggedError<InvalidNetwork>()("InvalidNetwork", {
  detail: Schema.String,
}) {
  override get message() {
    return this.detail;
  }
}

/** Another network, container or process already has what was asked for. */
export class NetworkConflict extends Schema.TaggedError<NetworkConflict>()("NetworkConflict", {
  detail: Schema.String,
}) {
  override get message() {
    return this.detail;
  }
}

export class NetworkNotFound extends Schema.TaggedError<NetworkNotFound>()("NetworkNotFound", {
  network: Schema.String,
}) {
  override get message() {
    return `The network ${this.network} does not exist. Create it first.`;
  }
}

export class NetworkFailed extends Schema.TaggedError<NetworkFailed>()("NetworkFailed", {
  step: Schema.String,
  detail: Schema.String,
}) {
  override get message() {
    return `${this.step} failed: ${this.detail}`;
  }
}
