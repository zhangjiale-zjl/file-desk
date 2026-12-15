# File Desk · 文件收发站

在自己的设备之间收发文件、文字和截图。两端打开同一个私有站点，一端拖入文件或粘贴内容，另一端从「待取内容」预览、复制或下载。

![文件收发站桌面界面，使用示例数据](docs/desktop.png)

## 日常使用

- 点击纸飞机区域输入文字，或直接粘贴截图。按 `Ctrl + Enter` 打开命名窗口，留空即可使用默认名称。
- 拖入文件或点击「选择文件」开始发送。支持暂停、继续和取消，重新选择同一文件可继续有效的上传任务。
- 按 `/` 搜索文件名，按文件、文字或图片筛选。点击名称查看内容或文件详情，勾选多项可打包下载或批量删除。
- 文件在上传和下载时校验长度与 SHA-256。取消或删除后，后台清理临时数据，待处理的任务显示在「清理状态」。

## 在本机运行

需要 Git、Node.js 24 和 npm。在仓库根目录执行以下命令。

```sh
git clone https://github.com/zhangjiale-zjl/file-desk.git
cd file-desk
npm ci
npm run dev
```

打开 [本地收发站](http://127.0.0.1:5173/)。在一个标签页发送一段文字，在另一个标签页刷新列表并预览，就可以验证收发流程。开发服务器使用本地模拟的对象存储。

## 构建与测试

```sh
npm run check
npm test
npm run build
npm start
```

生产构建的本机预览地址为 [127.0.0.1:5185](http://127.0.0.1:5185/)。保持预览进程运行，打开第二个终端，在仓库根目录执行集成测试。

```sh
npm run test:http
```

测试会生成临时文件，验证上传、下载、校验、取消、批量删除和清理。`npm test` 可单独运行，无需启动预览。

## 私有部署

应用使用 React、TypeScript、Vinext 和 Workers 运行时。文件与元数据通过 `BUCKET` 绑定写入 R2。**同一个部署共用一份文件列表，访问权限由托管层控制。** 本地服务只监听回环地址。部署到网络环境时，需同时保护网页、文件 API 和下载路径。

使用 ChatGPT Sites 时，可按以下步骤部署。

1. 创建仅所有者可访问的 Site，并使用该项目的源码工作区。
2. 将本仓库源码放入工作区，保留目标 Site 的 `.openai/hosting.json` 和 `project_id`。按 [绑定模板](.openai/hosting.example.json) 将 `r2` 设为 `BUCKET`。
3. 在目标项目中安装依赖并构建，通过 Sites 发布到仅所有者可见的范围。发布后，登录所有者账号验证收发，并确认未登录的窗口无法读取文件列表。

本地首次运行会根据模板生成 `.openai/hosting.json`。该文件、环境变量、构建产物和运行数据均由 `.gitignore` 排除。

## 项目结构

产品源码按模块放在 `src/` 下。收发台组合各功能模块，页面路由和 Worker 都使用同一套服务端请求处理逻辑。

| 目录 | 职责 |
| --- | --- |
| [src/app/](src/app/) | 页面入口、布局、全局样式与 API 路由 |
| [src/desk/](src/desk/) | 收发台、待取列表、预览、传输记录与批量删除 |
| [src/upload/](src/upload/) | 发送编辑区与上传任务调度 |
| [src/download/](src/download/) | 分段下载、完整性校验与 ZIP 打包 |
| [src/clipboard/](src/clipboard/) | 文字与图片的粘贴、命名和复制 |
| [src/server/](src/server/) | Worker 入口、文件存储、请求处理与取消清理 |
| [src/shared/](src/shared/) | 文件记录类型、图片格式、SHA-256 和操作取消 |
| [tests/](tests/) | 单元测试与 HTTP 集成测试 |
| [docs/](docs/) | 说明文档与界面截图 |
| [scripts/](scripts/) | 构建工具与本地预览支持 |

新增代码归入负责该行为的模块。浏览器和服务端共用的类型与规则放在 `src/shared/`，前端通过 HTTP 访问服务端。

## 许可

项目代码使用 [MIT 许可证](LICENSE)。Sites 的 Vite 插件保留[原始许可声明](scripts/vite/sites-vite-plugin.LICENSE)。GitHub 标志归 GitHub 所有，用于链接本项目的源代码。
