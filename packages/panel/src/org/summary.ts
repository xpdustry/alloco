const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

export interface Counts {
  readonly projects: number | undefined;
  readonly servers: number | undefined;
  readonly members: number | undefined;
}

export const factsOf = ({ projects, servers, members }: Counts): ReadonlyArray<string> => [
  ...(projects === undefined ? [] : [plural(projects, "project")]),
  ...(projects === undefined || servers === undefined ? [] : [plural(servers, "server")]),
  ...(members === undefined ? [] : [plural(members, "member")]),
];
