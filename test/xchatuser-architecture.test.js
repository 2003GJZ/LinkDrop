const assert = require('assert');
const fs = require('fs');
const path = require('path');

module.exports = function runXChatUserArchitectureTests() {
  const target = path.join(__dirname, '..', 'www', 'xchatuser.js');
  const source = fs.readFileSync(target, 'utf8');

  assert.match(source, /const FILE_CHANNEL_COUNT = .*: 4;/, 'should define multi-channel file transfer count');
  assert.match(source, /for \(let i = 0; i < FILE_CHANNEL_COUNT; i \+= 1\)/, 'should create multiple file channels');
  assert.match(source, /ranges:\s*collectChunkRanges\(pending\)/, 'should batch ACK ranges');
  assert.match(source, /type: '##RETRY_REQUEST##',[\s\S]*ranges/, 'should request missing chunks as ranges');
  assert.match(source, /splitChunkIntoPackets\(buffer, this\.#packetSize\)/, 'should packetize large chunks');
  assert.match(source, /onbufferedamountlow/, 'should use bufferedAmount low water mark');
};
