// CoreSimulator 1155.4+ drops legacy Indigo input while sends succeed; events go to `dtuhidd` (format from idb, MIT).

#import <Foundation/Foundation.h>

NS_ASSUME_NONNULL_BEGIN

typedef NS_ENUM(uint64_t, QooqiTouchEdge) {
  QooqiTouchEdgeNone = 0,
  QooqiTouchEdgeTop = 1,
  QooqiTouchEdgeLeft = 2,
  QooqiTouchEdgeBottom = 3,
  QooqiTouchEdgeRight = 4,
};

/// Whether CoreSimulator routes input through dtuhidd and drops legacy Indigo input; decided by version, as dtuhidd is on-demand.
BOOL QooqiCoreSimulatorUsesDTUHID(void);

NSString *_Nullable QooqiCoreSimulatorVersion(void);

@interface QooqiDTUHIDTransport : NSObject

- (instancetype)initWithDevice:(id)device NS_DESIGNATED_INITIALIZER;
- (instancetype)init NS_UNAVAILABLE;

- (BOOL)waitUntilReadyWithTimeout:(NSTimeInterval)timeout
                            error:(NSError **)error NS_SWIFT_NAME(waitUntilReady(timeout:));

- (BOOL)sendTouchAtX:(double)x y:(double)y down:(BOOL)down edge:(QooqiTouchEdge)edge;

- (BOOL)sendKeyUsage:(uint32_t)usage down:(BOOL)down;

- (BOOL)sendConsumerUsage:(uint16_t)usage down:(BOOL)down;

- (BOOL)flushWithTimeout:(NSTimeInterval)timeout;

- (void)invalidate;

@end

NS_ASSUME_NONNULL_END
