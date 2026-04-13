// Simulates a server that hangs and never responds (IMDS probe hang, etc.)
process.stdin.resume(); // keep process alive
// Never writes to stdout
