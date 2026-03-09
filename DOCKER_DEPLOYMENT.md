# LinkDrop Docker 打包与部署手册

本文档面向“把项目打成 Docker 镜像并部署到服务器”的场景。

## 1. 前提

1. 已安装 Docker（建议 24+）。
2. 服务器放通业务端口（默认 `8081`）。
3. 如使用 Nginx 反代，需开启 WebSocket Upgrade。

## 2. 构建镜像

在项目根目录执行：

```bash
docker build -t linkdrop:1.1.4 .
```

## 3. 直接运行容器

```bash
docker run -d \
  --name linkdrop \
  -p 8081:8081 \
  -e PORT=8081 \
  --restart unless-stopped \
  linkdrop:1.1.4
```

访问：

```text
http://你的服务器IP:8081
```

## 4. 使用私有房间 + TURN（推荐公网场景）

当前代码中，TURN 配置来自容器内的 `room_pwd.json`，并通过私有房间路由生效。

### 4.1 准备配置文件

在宿主机准备 `room_pwd.json`：

```json
[
  {
    "roomId": "team",
    "pwd": "5f4dcc3b5aa765d61d8327deb882cf99",
    "turns": [
      {
        "urls": [
          "turn:turn.example.com:3478?transport=udp",
          "turn:turn.example.com:3478?transport=tcp"
        ],
        "username": "turn-user",
        "credential": "turn-pass"
      }
    ],
    "remark": "team room"
  }
]
```

说明：

1. `pwd` 是“房间密码的 MD5”。
2. `turns` 可填多个 TURN 节点（建议 UDP+TCP 都配）。

### 4.2 挂载配置启动

```bash
docker run -d \
  --name linkdrop \
  -p 8081:8081 \
  -e PORT=8081 \
  -v /data/linkdrop/room_pwd.json:/app/room_pwd.json:ro \
  --restart unless-stopped \
  linkdrop:1.1.4
```

### 4.3 访问私有房间

路径示例：

```text
http://你的域名或IP:8081/team
```

输入房间密码后进入，服务端会把该房间的 `turns` 下发给客户端。

## 5. 常见问题

### Q1：启动时需要传递“中继配置文件”吗？

1. 仅局域网使用：不需要。
2. 公网跨 NAT，追求稳定互通：建议需要。

本项目不通过启动参数传 TURN；而是读取应用目录下 `room_pwd.json`。  
在 Docker 中，通常用 volume 挂载文件到 `/app/room_pwd.json`。

### Q2：是不是一定要搞 TURN？

1. 同一局域网：通常不需要。
2. 跨公网：有些网络组合可直连，有些不行（例如对称 NAT、企业网、移动网络限制 UDP）。
3. 你希望“可用性稳定可控”，就应部署 coturn 并配置到 `room_pwd.json`。

### Q3：公网模式和局域网模式会用 TURN 吗？

按当前代码，TURN 只在私有房间模式中由 `room_pwd.json` 下发。

## 6. 镜像发布（可选）

```bash
docker tag linkdrop:1.1.4 your-registry/linkdrop:1.1.4
docker push your-registry/linkdrop:1.1.4
```

服务器拉取：

```bash
docker pull your-registry/linkdrop:1.1.4
```
