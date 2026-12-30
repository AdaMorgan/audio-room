/* The sockets here are not real, so there is nothing to set. Emscripten answers with an error, and tor then drops incoming connections. */
#include <sys/socket.h>
int setsockopt(int fd, int level, int name, const void *value, socklen_t length) { (void)fd; (void)level; (void)name; (void)value; (void)length; return 0; }
