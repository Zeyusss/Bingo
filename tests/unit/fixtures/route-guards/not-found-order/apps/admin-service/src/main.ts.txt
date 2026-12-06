// Mounted before the routers: every request would answer 404.
app.use(notFoundHandler);
app.use("/api", router);
app.use(errorMiddleware);
