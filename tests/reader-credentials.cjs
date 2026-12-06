'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

// All keys are disposable. Mount only the endpoint's own directory into its container.
function credentials(dir) {
  const ssl = (...args) => execFileSync('openssl', args, {cwd:dir,stdio:'ignore'});
  ssl('req','-new','-x509','-newkey','ec','-pkeyopt','ec_paramgen_curve:secp384r1','-nodes',
    '-keyout','ca.key','-out','ca.pem','-days','1','-subj','/CN=Test CA',
    '-addext','basicConstraints=critical,CA:TRUE');
  function issue(name, usage, serial) {
    fs.mkdirSync(path.join(dir,name));
    fs.writeFileSync(path.join(dir,name+'.ext'), 'extendedKeyUsage='+usage+'\nsubjectAltName=IP:127.0.0.1,DNS:clickhouse\n');
    ssl('req','-new','-newkey','ec','-pkeyopt','ec_paramgen_curve:secp384r1','-nodes','-subj','/CN='+name,
      '-keyout',name+'/key.pem','-out',name+'.csr');
    ssl('x509','-req','-in',name+'.csr','-CA','ca.pem','-CAkey','ca.key','-set_serial',String(serial),
      '-extfile',name+'.ext','-days','1','-out',name+'/cert.pem');
    fs.copyFileSync(path.join(dir,'ca.pem'),path.join(dir,name,'ca.pem'));
  }
  issue('server','serverAuth',1);
  issue('first','clientAuth',2);
  issue('next','clientAuth',3);
  for (const role of ['server', 'first', 'next']) {
    fs.chmodSync(path.join(dir,role),0o755);
    for (const file of ['key.pem','ca.pem','cert.pem']) fs.chmodSync(path.join(dir,role,file),0o444);
  }
}

if (require.main === module) credentials(process.argv[2]);
module.exports = {credentials};
