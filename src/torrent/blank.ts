/**
 * 打包时用它代替几个用不到的组件：WebRTC、uTP（都要按系统编译，跨平台打包会带错）、
 * 路由器端口映射、IP 黑名单。WebTorrent 发现它们不可用就会跳过。
 */
export default undefined
export const RTCPeerConnection = undefined
export const RTCSessionDescription = undefined
export const RTCIceCandidate = undefined
