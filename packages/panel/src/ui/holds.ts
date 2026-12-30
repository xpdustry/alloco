/** Whether a list of children draws anything. What does not apply is left out as `null`. */
export const holds = (children: unknown): boolean =>
  Array.isArray(children)
    ? children.some(holds)
    : children !== null && children !== undefined && children !== false && children !== "";
