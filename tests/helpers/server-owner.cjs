'use strict';
// 测试工作进程被强制中断时，由专属 IPC 管道通知当前服务退出。
if (process.connected) process.once('disconnect', () => process.exit(1));
