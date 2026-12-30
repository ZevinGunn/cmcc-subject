// macOS 先约束出接口和本机地址，再把未连接的 TCP 描述符交给 Node/libuv。
#include <node_api.h>
#include <arpa/inet.h>
#include <fcntl.h>
#include <net/if.h>
#include <netinet/in.h>
#include <sys/socket.h>
#include <unistd.h>

static napi_value open_bound(napi_env env, napi_callback_info info) {
    napi_value args[2], result;
    size_t count = 2, len;
    char name[IF_NAMESIZE], address[INET_ADDRSTRLEN];
    struct sockaddr_in local = { .sin_len = sizeof(local), .sin_family = AF_INET };
    int fd = -1;
    if (napi_get_cb_info(env, info, &count, args, NULL, NULL) != napi_ok || count != 2 ||
        napi_get_value_string_utf8(env, args[0], NULL, 0, &len) != napi_ok || len >= sizeof(name) ||
        napi_get_value_string_utf8(env, args[0], name, sizeof(name), NULL) != napi_ok ||
        napi_get_value_string_utf8(env, args[1], NULL, 0, &len) != napi_ok || len >= sizeof(address) ||
        napi_get_value_string_utf8(env, args[1], address, sizeof(address), NULL) != napi_ok ||
        inet_pton(AF_INET, address, &local.sin_addr) != 1)
        goto fail;

    unsigned int expected = if_nametoindex(name), actual = 0;
    socklen_t size = sizeof(actual);
    if (!expected) goto fail;
    fd = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
    if (fd < 0 || fcntl(fd, F_SETFD, FD_CLOEXEC) < 0 ||
        setsockopt(fd, IPPROTO_IP, IP_BOUND_IF, &expected, sizeof(expected)) < 0 ||
        bind(fd, (struct sockaddr *)&local, sizeof(local)) < 0 ||
        getsockopt(fd, IPPROTO_IP, IP_BOUND_IF, &actual, &size) < 0 ||
        size != sizeof(actual) || actual != expected ||
        napi_create_int32(env, fd, &result) != napi_ok)
        goto fail;
    return result;

fail:
    if (fd >= 0) close(fd);
    napi_throw_error(env, "DIRECT_NETWORK_UNAVAILABLE", "无法绑定本机直连网卡");
    return NULL;
}

NAPI_MODULE_INIT() {
    napi_value open;
    if (napi_create_function(env, "openBound", NAPI_AUTO_LENGTH, open_bound, NULL, &open) != napi_ok)
        return NULL;
    return open;
}
