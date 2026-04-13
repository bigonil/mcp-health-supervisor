// Simulates a server that crashes on startup
process.stderr.write('crash-server: intentional crash\n');
process.exit(1);
