export const recipeYaml = (image = "alpine:3.20") => `slug: game
name: Game
runtime:
  image: ${image}
  user: { uid: 1000, gid: 1000 }
  cmd: [serve]
  workingDir: /data
volumes:
  - { name: data, target: /data }
install:
  - { name: Install, shell: { script: "true" } }
`;
