import { BlockList, isIPv4 } from 'node:net'

// DNS 引导和公网探测都不接受内网、运营商 NAT、保留地址和虚拟网卡的合成地址。
const excluded = new BlockList()
for (const subnet of ['0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16',
  '172.16.0.0/12', '192.0.0.0/24', '192.0.2.0/24', '192.168.0.0/16', '198.18.0.0/15', '198.51.100.0/24',
  '203.0.113.0/24', '224.0.0.0/3']) {
  const [ip, bits] = subnet.split('/')
  excluded.addSubnet(ip, Number(bits))
}

export function publicIPv4(value: string) {
  return isIPv4(value) && !excluded.check(value)
}
