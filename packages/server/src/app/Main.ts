const [mode, ...args] = process.argv.slice(2);

// A contained worker starts for every file job, so it loads neither the CLI nor the server.
if (mode === "worker") {
  const { main } = await import("@alloco/worker/Main.ts");
  await main(args);
} else {
  const { main } = await import("./Cli.ts");
  main(process.argv.slice(2));
}
