#!/bin/sh
# Gives the share group $1 read and write access to the volume mounted at /v.
set -eu
gid=$1
find /v -type d -exec chmod u+rwx,g+rwxs {} +
find /v -type f -exec chmod g+rw {} +
setfacl -R -P -m "g:$gid:rwX,m::rwX" /v
find /v -type d -exec setfacl -m "d:g:$gid:rwX,d:m::rwX" {} +
