FROM nginx:1.27-alpine
COPY deploy/nginx.conf /etc/nginx/conf.d/default.conf
COPY talk/ /usr/share/nginx/html/talk/
EXPOSE 80
